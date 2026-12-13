//! 下载队列：并发控制、进度上报、取消。

use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use kdj_core::models::{
    DownloadTask, DownloadVideoPage, Platform, Quality, SongSource, TaskKind, TaskPhase, TaskState,
    VideoDownloadRequest, VideoInfo,
};
use kdj_core::EventHub;
use kdj_providers::DownloadJob;
use serde::{Deserialize, Serialize};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};
use tokio_util::sync::CancellationToken;

use crate::activity_log::{ActivityCategory, ActivityLevel, ActivityLog, ActivityLogDraft};
use crate::state::AppState;

/// 队列只留这么多条，超出的从最老的**终态**任务开始丢（正在跑的不能丢）。
const MAX_HISTORY: usize = 200;

/// 进度节流：一次下载每秒能触发上百次 chunk 回调，若每次都广播，
/// WS 会被打爆（前端每收一条就 setState），而且 UI 上肉眼根本分不出 0.1% 的差别。
/// 规则：最多 4 次/秒，或进度前进 ≥1% 立刻发一次；状态变更永远立刻发。
const PROGRESS_MIN_INTERVAL: f64 = 0.25;
const PROGRESS_MIN_DELTA: f64 = 0.01;

/// 速度用滑动窗口算：瞬时值（本次 chunk / 本次耗时）抖得没法看，
/// 累计平均值又在网络变化时反应太慢。
const SPEED_WINDOW: f64 = 3.0;

/// 滑窗最多留这么多个采样点，够覆盖 3 秒还不至于无限涨。
const SPEED_SAMPLES: usize = 64;

/// CLI 自己的并发槽。AI 发起的下载立即开始，不排在用户队列后面，也不占用户的额度。
const CLI_LANE_CONCURRENCY: usize = 3;

const DOWNLOAD_JOURNAL_VERSION: u32 = 1;
const DOWNLOAD_JOURNAL_MAX_BYTES: u64 = 16 * 1024 * 1024;

fn now_secs() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0)
}

/// 重试前把上次失败原因挪到 previous_error；暂停后重开没有新错误，不覆盖旧底。
fn keep_previous_error(task: &mut DownloadTask) {
    if !task.error.is_empty() {
        task.previous_error = std::mem::take(&mut task.error);
    }
}

/// 单调秒。节流和测速只关心"过了多久"，用挂钟的话改系统时间会把速度算成天文数字。
fn monotonic() -> f64 {
    static BASE: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    BASE.get_or_init(std::time::Instant::now)
        .elapsed()
        .as_secs_f64()
}

fn new_id() -> String {
    format!("{:016x}", rand::random::<u64>())
}

fn is_terminal(state: TaskState) -> bool {
    matches!(
        state,
        TaskState::Done | TaskState::Failed | TaskState::Canceled
    )
}

/// 对当前 worker 而言已经不可再写的状态。Paused 不是历史终态，但暂停前的
/// 网络/FFmpeg future 可能晚到一拍，必须和取消一样挡住这些迟到回调。
fn stops_worker_updates(state: TaskState) -> bool {
    state == TaskState::Paused || is_terminal(state)
}

fn task_phase_name(phase: TaskPhase) -> &'static str {
    match phase {
        TaskPhase::Waiting => "waiting",
        TaskPhase::Authorizing => "authorizing",
        TaskPhase::Resolving => "resolving",
        TaskPhase::Downloading => "downloading",
        TaskPhase::PostProcessing => "post_processing",
        TaskPhase::Relocating => "relocating",
        TaskPhase::Importing => "importing",
        TaskPhase::Completed => "completed",
    }
}

/// 把可能含 URL、查询参数、本地路径或账号信息的原始错误归成有限类别。
/// Debug 日志和用户活动日志都只写类别；完整错误仍留在下载任务 UI 中供当次排查。
fn safe_failure_kind(error: &str) -> &'static str {
    let lower = error.to_ascii_lowercase();
    if lower.contains("取消") || lower.contains("cancel") {
        "canceled"
    } else if lower.contains("移入目标文件夹") || lower.contains("relocat") {
        "relocation"
    } else if lower.contains("加入曲库") || lower.contains("入库") || lower.contains("import")
    {
        "library_import"
    } else if lower.contains("429") || lower.contains("-509") || lower.contains("限流") {
        "rate_limited"
    } else if lower.contains("非公网") || lower.contains("内网地址") || lower.contains("fake-ip") {
        "address_rejected"
    } else if lower.contains("401")
        || lower.contains("403")
        || lower.contains("鉴权")
        || lower.contains("登录")
        || lower.contains("auth")
    {
        "authentication"
    } else if lower.contains("超时") || lower.contains("timeout") || lower.contains("timed out") {
        "timeout"
    } else if lower.contains("decode") || lower.contains("解码") {
        "decode"
    } else if lower.contains("ffmpeg") || lower.contains("转码") || lower.contains("合并") {
        "post_processing"
    } else if lower.contains("provider") || lower.contains("来源") {
        "provider"
    } else if lower.contains("磁盘")
        || lower.contains("permission")
        || lower.contains("denied")
        || lower.contains("io error")
    {
        "local_io"
    } else if error.trim().is_empty() {
        "none"
    } else {
        "other"
    }
}

fn task_lifetime_ms(task: &DownloadTask) -> u64 {
    let seconds = task.updated_at - task.created_at;
    if !seconds.is_finite() || seconds <= 0.0 {
        return 0;
    }
    (seconds * 1_000.0).min(u64::MAX as f64) as u64
}

/// 滑动窗口测速：窗口两端的字节差 / 时间差。
fn window_speed(samples: &mut VecDeque<(f64, u64)>, now: f64) -> f64 {
    while samples.len() > 2 && now - samples[0].0 > SPEED_WINDOW {
        samples.pop_front();
    }
    if samples.len() < 2 {
        return 0.0;
    }
    let (t0, b0) = samples[0];
    let (t1, b1) = samples[samples.len() - 1];
    let dt = t1 - t0;
    // 两个采样挨得太近时分母趋零，算出来是几个 GB/s，不如报 0
    if dt <= 0.05 {
        return 0.0;
    }
    ((b1 as f64 - b0 as f64) / dt).max(0.0)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct AudioRetry {
    source: SongSource,
    quality: Quality,
    analyze: bool,
    dest_dir: String,
    /// `dest_dir` 来自默认下载文件夹（未指定目标，或拖进「全部曲目」）：开跑前随设置更新。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    follow_default_dir: bool,
    /// 歌单子文件夹名（已清洗），见 [`default_output_dir`]。
    #[serde(default, skip_serializing_if = "String::is_empty")]
    folder: String,
    external_preparation: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct VideoRetry {
    request: VideoDownloadRequest,
    /// 实际成品目录；request.dest_dir 为空时它是默认下载目录，开跑前随设置更新。
    output_dir: String,
    /// 与音频任务相同：只声明“需要一次性来源”，平台挑战仍由外部适配器完成。
    #[serde(default)]
    external_preparation: bool,
}

struct Entry {
    task: DownloadTask,
    cancel: CancellationToken,
    audio_retry: Option<AudioRetry>,
    video_retry: Option<VideoRetry>,
    /// WebView 在“开始/重试”这一刻生成的短期播放流。消费一次即清空；失败重试
    /// 必须重新生成，绝不能拿过期 POT/GVS URL 再撞一次 403。
    prepared_source_url: Option<String>,
    /// 每次真正获得并发槽、开始外部准备时递增。所有回传都必须带同一代号，防止
    /// 暂停/重试边界上的旧异步响应污染新一轮任务。
    preparation_attempt: u64,
    /// One generation per spawned worker, including retries that need no external preparation.
    /// Unlike task state, this identity never becomes writable again for an old worker.
    worker_generation: u64,
    /// Registered before spawning, so executor wake order cannot become queue order.
    admission: Option<(u64, u64, bool, bool)>,
    /// 测速滑窗：(单调秒, 已下字节)
    samples: VecDeque<(f64, u64)>,
    /// 上一次真正广播出去的时刻 / 进度。`-1.0` = 还没广播过，第一次一定放行。
    last_emit: f64,
    last_progress: f64,
}

impl Entry {
    /// 跟随默认下载文件夹的任务改用 `dir`；显式指定了文件夹的任务不动。
    /// provider 永远写进当前设置的目录，成品目录若还钉在入队时的旧值，
    /// 文件就会先下到新文件夹、处理完又被挪回旧文件夹。
    fn follow_default_dir(&mut self, dir: &str) -> bool {
        if dir.trim().is_empty() {
            return false;
        }
        let target = match self.task.kind {
            TaskKind::Audio => {
                let Some(retry) = self.audio_retry.as_mut() else {
                    return false;
                };
                let target = default_output_dir(dir, &retry.folder);
                if !(retry.follow_default_dir || self.task.dest_dir.trim().is_empty())
                    || retry.dest_dir == target
                {
                    return false;
                }
                retry.dest_dir = target.clone();
                target
            }
            TaskKind::Video => {
                let Some(retry) = self.video_retry.as_mut() else {
                    return false;
                };
                let target = default_output_dir(dir, &retry.request.folder);
                let explicit = !retry.request.dest_dir.trim().is_empty();
                if (explicit && !retry.request.follow_default_dir) || retry.output_dir == target {
                    return false;
                }
                retry.output_dir = target.clone();
                if explicit {
                    retry.request.dest_dir = target.clone();
                }
                target
            }
        };
        if !self.task.dest_dir.trim().is_empty() {
            self.task.dest_dir = target.clone();
        }
        self.task.output_dir = target;
        true
    }

    fn new(task: DownloadTask, cancel: CancellationToken) -> Self {
        Entry {
            task,
            cancel,
            audio_retry: None,
            video_retry: None,
            prepared_source_url: None,
            preparation_attempt: 0,
            worker_generation: 1,
            admission: None,
            samples: VecDeque::new(),
            last_emit: -1.0,
            last_progress: -1.0,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedEntry {
    task: DownloadTask,
    #[serde(default)]
    audio_retry: Option<AudioRetry>,
    #[serde(default)]
    video_retry: Option<VideoRetry>,
}

impl PersistedEntry {
    fn snapshot(entry: &Entry) -> Self {
        Self {
            task: entry.task.clone(),
            audio_retry: entry.audio_retry.clone(),
            video_retry: entry.video_retry.clone(),
        }
    }

    fn restore(mut self) -> Option<(String, Entry)> {
        if self.task.id.trim().is_empty() {
            return None;
        }
        // v1 旧 journal 的 task 没有公开 source_key，但可恢复的请求里仍然保留着。
        // 启动时就地回填，已下完的 B 站视频不用重下也能复制分享。
        if self.task.source_key.trim().is_empty() {
            self.task.source_key = match self.task.kind {
                TaskKind::Audio => self
                    .audio_retry
                    .as_ref()
                    .map(|retry| retry.source.key.trim())
                    .unwrap_or_default(),
                TaskKind::Video => self
                    .video_retry
                    .as_ref()
                    .map(|retry| retry.request.bvid.trim())
                    .unwrap_or_default(),
            }
            .to_string();
        }
        match self.task.kind {
            TaskKind::Audio => self.video_retry = None,
            TaskKind::Video => self.audio_retry = None,
        }
        // v1 队列没有把分 P 放在公开任务字段里，但重试请求一直保存着 page_index。
        // 恢复时补回，避免应用重启后把原本的 P3 显示/重试成看不出的普通视频。
        if self.task.kind == TaskKind::Video && self.task.platform == Platform::Bilibili {
            if let Some(request) = self.video_retry.as_ref().map(|retry| &retry.request) {
                self.task.video_only = request.video_only;
                if self.task.video_page.is_none() {
                    self.task.video_page = Some(DownloadVideoPage {
                        index: request.page_index,
                        count: request.page_count,
                        title: request.page_title.clone(),
                    });
                }
            }
        }
        self.task.progress = if self.task.progress.is_finite() {
            self.task.progress.clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.task.speed_bps = 0.0;
        if !self.task.created_at.is_finite() {
            self.task.created_at = now_secs();
        }
        if !self.task.updated_at.is_finite() {
            self.task.updated_at = self.task.created_at;
        }

        // 进程消失后没有任何旧 worker 还活着。所有未完成状态统一恢复为 Paused，
        // 用户点“开始”时用冻结的 retry 参数创建新 worker；绝不能恢复成一个永远
        // 没有执行者的 queued/running 假状态。
        if matches!(
            self.task.state,
            TaskState::Queued | TaskState::Running | TaskState::Processing
        ) {
            if self.audio_retry.is_some() || self.video_retry.is_some() {
                self.task.state = TaskState::Paused;
                self.task.phase = TaskPhase::Waiting;
                self.task.error.clear();
            } else {
                self.task.state = TaskState::Failed;
                self.task.phase = TaskPhase::Waiting;
                self.task.error = "任务缺少可恢复的下载参数".into();
            }
            self.task.updated_at = now_secs();
        }
        if self.task.state == TaskState::Done {
            self.task.phase = TaskPhase::Completed;
        }

        let id = self.task.id.clone();
        let mut entry = Entry::new(self.task, CancellationToken::new());
        entry.audio_retry = self.audio_retry;
        entry.video_retry = self.video_retry;
        Some((id, entry))
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct DownloadJournal {
    version: u32,
    entries: Vec<PersistedEntry>,
}

fn quarantine_invalid_journal(path: &Path, error: &anyhow::Error) -> Result<()> {
    let name = path
        .file_name()
        .context("下载队列文件缺少文件名")?
        .to_string_lossy();
    let backup = path.with_file_name(format!(
        "{name}.corrupt-{}-{:08x}",
        now_secs() as u64,
        rand::random::<u32>()
    ));
    fs::rename(path, &backup).with_context(|| {
        format!(
            "下载队列损坏（{error:#}），且无法保留到 {}",
            backup.display()
        )
    })?;
    tracing::warn!(
        "下载队列文件损坏，已保留副本 {}：{error:#}",
        backup.display()
    );
    Ok(())
}

struct LoadedJournal {
    entries: BTreeMap<String, Entry>,
    changed: bool,
    read_only: Option<String>,
}

impl Default for LoadedJournal {
    fn default() -> Self {
        Self { entries: BTreeMap::new(), changed: true, read_only: None }
    }
}

fn dropped_journal_paths(raw: &serde_json::Value, written: &serde_json::Value, path: &str, lost: &mut Vec<String>) {
    match (raw, written) {
        (serde_json::Value::Object(raw), serde_json::Value::Object(written)) => {
            for (key, value) in raw {
                let child = format!("{path}.{key}");
                match written.get(key) {
                    Some(other) => dropped_journal_paths(value, other, &child, lost),
                    None => lost.push(child),
                }
            }
        }
        (serde_json::Value::Array(raw), serde_json::Value::Array(written)) => {
            for (index, value) in raw.iter().enumerate() {
                let child = format!("{path}[{index}]");
                match written.get(index) {
                    Some(other) => dropped_journal_paths(value, other, &child, lost),
                    None => lost.push(child),
                }
            }
        }
        (serde_json::Value::Object(_) | serde_json::Value::Array(_), _) => lost.push(path.to_string()),
        _ => {}
    }
}

fn load_journal(path: &Path) -> Result<LoadedJournal> {
    match fs::symlink_metadata(path) {
        Ok(metadata)
            if !metadata.file_type().is_file()
                || metadata.len() == 0
                || metadata.len() > DOWNLOAD_JOURNAL_MAX_BYTES =>
        {
            let error = anyhow::anyhow!("下载队列文件类型或大小无效");
            quarantine_invalid_journal(path, &error)?;
            return Ok(LoadedJournal::default());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(LoadedJournal::default()),
        Err(error) => {
            return Err(error).with_context(|| format!("检查下载队列失败：{}", path.display()))
        }
    }
    let body = match fs::read(path) {
        Ok(body) => body,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(LoadedJournal::default()),
        Err(error) => {
            return Err(error).with_context(|| format!("读取下载队列失败：{}", path.display()))
        }
    };
    let raw: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(raw) => raw,
        Err(parse_error) => {
            let error = anyhow::Error::new(parse_error).context("解析下载队列失败");
            quarantine_invalid_journal(path, &error)?;
            return Ok(LoadedJournal::default());
        }
    };
    let journal: DownloadJournal = match serde_json::from_value(raw.clone()) {
        Ok(journal) => journal,
        Err(error) => return Ok(LoadedJournal {
            entries: BTreeMap::new(), changed: false,
            read_only: Some(format!("下载记录只读，当前版本无法读取，原文件未修改：{error}")),
        }),
    };
    let mut lost = Vec::new();
    dropped_journal_paths(&raw, &serde_json::to_value(&journal)?, "$", &mut lost);
    let mut read_only = if journal.version != DOWNLOAD_JOURNAL_VERSION {
        Some(format!("下载记录只读，不支持版本 {}，原文件未修改", journal.version))
    } else if !lost.is_empty() {
        Some(format!("下载记录只读，当前版本无法保留字段：{}；原文件未修改", lost.join("、")))
    } else { None };
    let mut entries = BTreeMap::new();
    let mut changed = false;
    for (index, persisted) in journal.entries.into_iter().enumerate() {
        let before = serde_json::to_value(&persisted)?;
        if let Some((id, entry)) = persisted.restore() {
            let after = serde_json::to_value(PersistedEntry::snapshot(&entry))?;
            let mut lost = Vec::new();
            dropped_journal_paths(&before, &after, &format!("$.entries[{index}]"), &mut lost);
            if !lost.is_empty() {
                read_only = Some(format!("下载记录只读，恢复时会丢失字段：{}；原文件未修改", lost.join("、")));
            }
            changed |= before != after;
            if entries.insert(id, entry).is_some() {
                read_only = Some(format!("下载记录只读，重复任务标识：$.entries[{index}].task.id；原文件未修改"));
            }
        } else {
            read_only = Some(format!("下载记录只读，无效任务标识：$.entries[{index}].task.id；原文件未修改"));
        }
    }
    Ok(LoadedJournal { entries, changed, read_only })
}

#[cfg(not(windows))]
fn commit_journal_temp(tmp: &Path, path: &Path) -> Result<()> {
    fs::rename(tmp, path).with_context(|| format!("提交下载队列失败：{}", path.display()))
}

#[cfg(windows)]
fn commit_journal_temp(tmp: &Path, path: &Path) -> Result<()> {
    if !path.exists() {
        return fs::rename(tmp, path)
            .with_context(|| format!("提交下载队列失败：{}", path.display()));
    }
    let parent = path.parent().context("下载队列文件缺少父目录")?;
    let name = path
        .file_name()
        .context("下载队列文件缺少文件名")?
        .to_string_lossy();
    let backup = parent.join(format!(
        ".{name}.backup-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    fs::rename(path, &backup).with_context(|| format!("暂存旧下载队列失败：{}", path.display()))?;
    if let Err(commit_error) = fs::rename(tmp, path) {
        if let Err(restore_error) = fs::rename(&backup, path) {
            anyhow::bail!(
                "提交新下载队列失败：{commit_error}；恢复旧队列也失败：{restore_error}；旧队列保留在 {}",
                backup.display()
            );
        }
        return Err(commit_error).with_context(|| format!("提交下载队列失败：{}", path.display()));
    }
    if let Err(error) = fs::remove_file(&backup) {
        tracing::warn!("清理旧下载队列备份失败 {}：{error}", backup.display());
    }
    Ok(())
}

/// Snapshot the bytes being replaced, independently of workshop/project snapshots.
fn snapshot_download_journal(path: &Path, bytes: &[u8]) -> Result<()> {
    let root = path.parent().context("下载队列文件缺少父目录")?.join("workshop-backups");
    let now = SystemTime::now();
    let seconds = now.duration_since(UNIX_EPOCH)?.as_secs();
    for (kind, name) in [
        ("auto", format!("download-queue-{seconds:020}.json")),
        ("daily", format!("download-queue-{:010}.json", seconds / 86400)),
    ] {
        let dir = root.join(kind);
        fs::create_dir_all(&dir)?;
        let target = dir.join(name);
        if kind == "auto" {
            let recent = fs::read_dir(&dir)?.filter_map(|entry| entry.ok())
                .filter(|entry| entry.file_name().to_string_lossy().starts_with("download-queue-"))
                .filter_map(|entry| entry.metadata().ok()?.modified().ok()).max();
            if recent.is_some_and(|time| now.duration_since(time).map_or(true, |age| age.as_secs() < 600)) {
                continue;
            }
        }
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let mut file = match options.open(&target) {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error.into()),
        };
        if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&target);
            return Err(error.into());
        }
    }
    Ok(())
}

fn write_journal(path: &Path, entries: &BTreeMap<String, Entry>) -> Result<()> {
    let parent = path.parent().context("下载队列文件缺少父目录")?;
    fs::create_dir_all(parent)
        .with_context(|| format!("创建下载队列目录失败：{}", parent.display()))?;
    let journal = DownloadJournal {
        version: DOWNLOAD_JOURNAL_VERSION,
        entries: entries.values().map(PersistedEntry::snapshot).collect(),
    };
    let mut body = serde_json::to_vec_pretty(&journal).context("序列化下载队列失败")?;
    body.push(b'\n');
    match fs::read(path) {
        Ok(previous) => {
            if previous == body { return Ok(()); }
            snapshot_download_journal(path, &previous)?;
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error).context("读取下载队列备份源失败"),
    }
    let name = path
        .file_name()
        .context("下载队列文件缺少文件名")?
        .to_string_lossy();
    let tmp = parent.join(format!(
        ".{name}.tmp-{}-{:016x}",
        std::process::id(),
        rand::random::<u64>()
    ));
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    let mut file = options
        .open(&tmp)
        .with_context(|| format!("创建下载队列临时文件失败：{}", tmp.display()))?;
    let write_result = file
        .write_all(&body)
        .and_then(|_| file.sync_all())
        .with_context(|| format!("写入下载队列临时文件失败：{}", tmp.display()));
    drop(file);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    if let Err(error) = commit_journal_temp(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(error);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        if let Err(error) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
            tracing::warn!("保护下载队列文件失败 {}：{error}", path.display());
        }
        if let Ok(directory) = fs::File::open(parent) {
            if let Err(error) = directory.sync_all() {
                tracing::warn!("同步下载队列目录失败 {}：{error}", parent.display());
            }
        }
    }
    Ok(())
}

/// 外部准备适配器为任务生成受保护媒体源所需的稳定输入。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PendingDownloadPreparation {
    Audio {
        id: String,
        attempt: u64,
        platform: Platform,
        source: SongSource,
        quality: Quality,
    },
    Video {
        id: String,
        attempt: u64,
        platform: Platform,
        request: VideoDownloadRequest,
    },
}

impl PendingDownloadPreparation {
    fn id(&self) -> &str {
        match self {
            Self::Audio { id, .. } | Self::Video { id, .. } => id,
        }
    }
}

pub struct DownloadManager {
    hub: EventHub,
    activity_log: Option<ActivityLog>,
    entries: Mutex<BTreeMap<String, Entry>>,
    /// None 只用于这一模块的纯内存单元测试；桌面服务始终传正式 journal 路径。
    journal_path: Option<PathBuf>,
    read_only: Option<String>,
    /// 并发闸门 + 它当前的额度。设置里的 `concurrent_downloads` 变了才重建。
    ///
    /// 额度要一起存着：换掉 `Semaphore` 意味着**正在下的那几条还攥着旧闸门的令牌**，
    /// 新闸门却是满额的，这一瞬间的实际并发是新旧之和。所以值没变就绝不能换——
    /// 而前端改任何一项设置都会 `PUT /api/settings`，不判等的话每改一次
    /// 「下载目录」都会把并发悄悄翻一倍。
    permits: Mutex<(u32, Arc<Semaphore>)>,
    /// 「自动下载」开关。关着时任务照样入队，但停在 `queued` 不动，
    /// 等开关拨开（`PUT /api/settings`）再一起放行——开关本身就是"现在开始下"。
    auto_start: watch::Sender<bool>,
    /// 一次性放行信号。每条任务记住入队时的序号，点击「开始下载」只放行
    /// 点击前已经在队列里的任务，之后新加入的任务不会偷偷跟着开始。
    start_generation: watch::Sender<u64>,
    admission_changed: watch::Sender<u64>,
    admission_batch: Mutex<()>,
    /// CLI 发起、仍由一条 CLI 连接持有的任务。它们走 `cli_permits`，不参与用户队列的排序。
    cli_lane: Mutex<HashSet<String>>,
    cli_permits: Arc<Semaphore>,
}

struct AdmissionWake(Arc<DownloadManager>);
impl Drop for AdmissionWake {
    fn drop(&mut self) { self.0.wake_admission(); }
}

/// A worker never receives an unscoped task mutation API. Its identity is frozen before spawn;
/// every write and one-shot source consumption checks it under the manager's entries lock.
#[derive(Clone)]
struct DownloadAttempt {
    manager: Arc<DownloadManager>,
    id: String,
    generation: u64,
}

impl DownloadAttempt {
    /// Linearize local publication with pause/retry. The operation must be synchronous
    /// and must not call back into DownloadManager while its entries lock is held.
    fn commit<T>(&self, operation: impl FnOnce() -> T) -> Option<T> {
        let entries = self.manager.entries.lock().unwrap();
        let entry = entries.get(&self.id)?;
        if entry.worker_generation != self.generation
            || entry.cancel.is_cancelled()
            || stops_worker_updates(entry.task.state)
        {
            return None;
        }
        Some(operation())
    }

    fn current(&self) -> bool {
        self.manager
            .entries
            .lock()
            .unwrap()
            .get(&self.id)
            .is_some_and(|entry| {
                entry.worker_generation == self.generation
                    && !entry.cancel.is_cancelled()
                    && !stops_worker_updates(entry.task.state)
            })
    }

    fn phase(&self, phase: TaskPhase) {
        self.manager
            .update_active(&self.id, Some(self.generation), |task| task.phase = phase);
    }

    fn progress(&self, downloaded: u64, total: u64) {
        self.manager
            .progress_inner(&self.id, Some(self.generation), None, downloaded, total);
    }

    fn settle(&self, state: TaskState, error: &str) {
        self.manager
            .settle_for(&self.id, Some(self.generation), state, error);
    }

    fn finish(&self, path: &Path, track_id: Option<i64>) -> bool {
        self.manager.finish_file(
            &self.id,
            Some(self.generation),
            path,
            TaskState::Done,
            "",
            track_id,
        )
    }

    fn fail_after_download(&self, path: &Path, error: &str) {
        self.manager.finish_file(
            &self.id,
            Some(self.generation),
            path,
            TaskState::Failed,
            error,
            None,
        );
    }

    fn apply_video_resolution(&self, info: &VideoInfo) {
        self.manager
            .apply_video_resolution_for(&self.id, Some(self.generation), info);
    }

    fn peek_prepared_source_url(&self) -> Option<String> {
        self.manager
            .entries
            .lock()
            .unwrap()
            .get(&self.id)
            .filter(|entry| {
                entry.worker_generation == self.generation
                    && !entry.cancel.is_cancelled()
                    && !stops_worker_updates(entry.task.state)
            })
            .and_then(|entry| entry.prepared_source_url.clone())
    }

    fn take_prepared_source_url(&self) -> Option<String> {
        self.manager
            .entries
            .lock()
            .unwrap()
            .get_mut(&self.id)
            .filter(|entry| {
                entry.worker_generation == self.generation
                    && !entry.cancel.is_cancelled()
                    && !stops_worker_updates(entry.task.state)
            })
            .and_then(|entry| entry.prepared_source_url.take())
    }
}

impl DownloadManager {
    pub fn new(hub: EventHub, concurrency: u32, auto_start: bool) -> Self {
        Self::from_entries(hub, concurrency, auto_start, BTreeMap::new(), None)
    }

    /// 仅在恢复状态发生变化时回写；无法无损往返的记录保持只读，原文件不动。
    pub fn open(
        hub: EventHub,
        concurrency: u32,
        auto_start: bool,
        journal_path: PathBuf,
    ) -> Result<Self> {
        let loaded = load_journal(&journal_path)?;
        let mut manager = Self::from_entries(hub, concurrency, auto_start, loaded.entries, Some(journal_path));
        manager.read_only = loaded.read_only;
        if let Some(error) = manager.read_only_error() {
            tracing::error!("{error}");
            crate::diagnostics::record("error", "storage", "downloads.read_only", error);
        } else if loaded.changed {
            manager.persist_now()?;
        }
        Ok(manager)
    }

    fn from_entries(
        hub: EventHub,
        concurrency: u32,
        auto_start: bool,
        entries: BTreeMap<String, Entry>,
        journal_path: Option<PathBuf>,
    ) -> Self {
        let concurrency = concurrency.max(1);
        DownloadManager {
            hub,
            activity_log: None,
            entries: Mutex::new(entries),
            journal_path,
            read_only: None,
            permits: Mutex::new((concurrency, Arc::new(Semaphore::new(concurrency as usize)))),
            auto_start: watch::channel(auto_start).0,
            start_generation: watch::channel(0).0,
            admission_changed: watch::channel(0).0,
            admission_batch: Mutex::new(()),
            cli_lane: Mutex::new(HashSet::new()),
            cli_permits: Arc::new(Semaphore::new(CLI_LANE_CONCURRENCY)),
        }
    }

    pub fn with_activity_log(mut self, activity_log: ActivityLog) -> Self {
        self.activity_log = Some(activity_log);
        self
    }

    /// 为异步任务补齐 HTTP「已受理」之后的最终结果。只写有限、脱敏字段；
    /// title/source_key/path/error 都可能包含隐私或短期凭据，禁止进入 Debug 输出。
    fn record_terminal(&self, task: &DownloadTask) {
        let lifetime_ms = task_lifetime_ms(task);
        let failure_kind = safe_failure_kind(&task.error);
        let phase = task_phase_name(task.phase);
        if task.state == TaskState::Failed {
            crate::diagnostics::record("error", "platform", "download.terminal", &format!("platform={} phase={phase} elapsed_ms={lifetime_ms} error={}", task.platform.as_str(), task.error));
        }
        let kind = match task.kind {
            TaskKind::Audio => "音频",
            TaskKind::Video => "视频",
        };
        let result = match task.state {
            TaskState::Done => "完成",
            TaskState::Failed => "失败",
            TaskState::Canceled => "取消",
            _ => return,
        };
        let detail = format!(
            "阶段：{phase}；已下载：{} 字节；总量：{} 字节；已生成文件：{}；已入库：{}；失败类别：{failure_kind}",
            task.downloaded_bytes,
            task.total_bytes,
            if task.path.is_empty() { "否" } else { "是" },
            if task.track_id.is_some() { "是" } else { "否" },
        );
        if let Some(activity_log) = &self.activity_log {
            activity_log.record(ActivityLogDraft {
                category: ActivityCategory::Network,
                level: if task.state == TaskState::Failed {
                    ActivityLevel::Error
                } else {
                    ActivityLevel::Info
                },
                action: format!("{kind}下载{result}"),
                detail,
                target: task.platform.as_str().into(),
                status: None,
                duration_ms: Some(lifetime_ms),
                count: 1,
            });
        }
        if task.state == TaskState::Failed {
            tracing::warn!(
                task_id = %task.id,
                kind,
                platform = task.platform.as_str(),
                phase,
                lifetime_ms,
                downloaded_bytes = task.downloaded_bytes,
                total_bytes = task.total_bytes,
                has_output = !task.path.is_empty(),
                imported = task.track_id.is_some(),
                failure_kind,
                "下载任务结束"
            );
        } else {
            tracing::info!(
                task_id = %task.id,
                kind,
                platform = task.platform.as_str(),
                state = ?task.state,
                phase,
                lifetime_ms,
                downloaded_bytes = task.downloaded_bytes,
                total_bytes = task.total_bytes,
                has_output = !task.path.is_empty(),
                imported = task.track_id.is_some(),
                "下载任务结束"
            );
        }
    }

    pub fn read_only_error(&self) -> Option<&str> {
        self.read_only.as_deref()
    }

    fn persist_locked(&self, entries: &BTreeMap<String, Entry>) -> Result<()> {
        if let Some(error) = self.read_only_error() { anyhow::bail!("{error}"); }
        let Some(path) = self.journal_path.as_deref() else {
            return Ok(());
        };
        write_journal(path, entries)
    }

    fn persist_locked_or_warn(&self, entries: &BTreeMap<String, Entry>) {
        if let Err(error) = self.persist_locked(entries) {
            tracing::error!("下载队列持久化失败：{error:#}");
        }
    }

    fn persist_now(&self) -> Result<()> {
        let entries = self.entries.lock().unwrap();
        self.persist_locked(&entries)
    }

    pub fn set_concurrency(&self, concurrency: u32) {
        // 0 会把闸门焊死，一条也下不动
        let concurrency = concurrency.max(1);
        let mut permits = self.permits.lock().unwrap();
        if permits.0 == concurrency {
            return;
        }
        *permits = (concurrency, Arc::new(Semaphore::new(concurrency as usize)));
    }

    /// 当前的闸门。取出来就放锁，别在 `.await` 期间攥着 `Mutex`。
    /// 默认下载文件夹改了：还没开跑的任务立刻改指新目录，队列里显示的落点才是真的。
    /// 失败项留到重试那一刻再跟随；正在跑的任务保持开跑时的目录。
    pub fn follow_default_dir(&self, dir: &str) {
        let mut entries = self.entries.lock().unwrap();
        let mut changed = Vec::new();
        for entry in entries.values_mut() {
            if matches!(entry.task.state, TaskState::Queued | TaskState::Paused)
                && entry.follow_default_dir(dir)
            {
                entry.task.updated_at = now_secs();
                changed.push(entry.task.clone());
            }
        }
        if changed.is_empty() {
            return;
        }
        self.persist_locked_or_warn(&entries);
        drop(entries);
        for task in &changed {
            self.hub.publish("download.updated", task);
        }
    }

    fn permits(&self) -> Arc<Semaphore> {
        self.permits.lock().unwrap().1.clone()
    }

    /// 拨动「自动下载」。拨开的那一刻攒着的任务会自己往下走。
    pub fn set_auto_start(&self, enabled: bool) {
        // send_replace 而不是 send：没有接收者（队列是空的）时 send 会报错
        self.auto_start.send_replace(enabled);
        self.wake_admission();
    }

    pub fn auto_start_enabled(&self) -> bool {
        *self.auto_start.borrow()
    }

    pub fn start_generation(&self) -> u64 {
        *self.start_generation.borrow()
    }

    pub fn release_queued(&self) {
        self.start_generation
            .send_modify(|generation| *generation += 1);
        self.wake_admission();
    }

    fn wake_admission(&self) {
        self.admission_changed.send_modify(|revision| *revision = revision.wrapping_add(1));
    }

    fn register_admission(&self, id: &str, generation: u64, queued: u64, auto: bool, immediate: bool) {
        if let Some(entry) = self.entries.lock().unwrap().get_mut(id) {
            if entry.worker_generation == generation {
                entry.admission = Some((generation, queued, auto, immediate));
            }
        }
        self.wake_admission();
    }

    fn first_admitted(&self, id: &str, generation: u64) -> bool {
        // Lock contention is not a queue decision: returning false here can put
        // even the first worker to sleep without any later admission wake.
        // This guard only spans synchronous registration/checks, never an await.
        let _batch = self.admission_batch.lock().unwrap();
        let started = self.start_generation();
        let auto_start = self.auto_start_enabled();
        let cli_lane = self.cli_lane.lock().unwrap().clone();
        let entries = self.entries.lock().unwrap();
        entries.values().filter(|entry| {
            entry.task.state == TaskState::Queued && !entry.cancel.is_cancelled()
                && !cli_lane.contains(&entry.task.id)
                && entry.admission.is_some_and(|(worker, queued, auto, immediate)| {
                    worker == entry.worker_generation && (immediate || started > queued || (auto && auto_start))
                })
        }).min_by(|a, b| a.task.created_at.total_cmp(&b.task.created_at).then_with(|| a.task.id.cmp(&b.task.id)))
            .is_some_and(|entry| entry.task.id == id && entry.worker_generation == generation)
    }

    /// 把任务交给 CLI 通道。必须在 `start_tasks` 之前调用，新 worker 才会走 CLI 的并发槽。
    pub fn join_cli_lane(&self, ids: &[String]) {
        self.cli_lane.lock().unwrap().extend(ids.iter().cloned());
        self.wake_admission();
    }

    pub fn leave_cli_lane(&self, ids: &[String]) {
        let mut lane = self.cli_lane.lock().unwrap();
        for id in ids {
            lane.remove(id);
        }
        drop(lane);
        self.wake_admission();
    }

    fn in_cli_lane(&self, id: &str) -> bool {
        self.cli_lane.lock().unwrap().contains(id)
    }

    /// 按创建时间升序列出，前端队列面板要的就是这个顺序。
    pub fn list(&self) -> Vec<DownloadTask> {
        let entries = self.entries.lock().unwrap();
        let mut tasks: Vec<DownloadTask> =
            entries.values().map(|entry| entry.task.clone()).collect();
        tasks.sort_by(|a, b| a.created_at.total_cmp(&b.created_at));
        tasks
    }

    /// 已完成（或入库失败但留有路径）而落盘文件已不在原位置的任务 id。只在前端显式询问时 stat，
    /// 不进广播/进度热路径；锁外 stat，慢盘不会卡住队列。
    pub fn missing_files(&self) -> Vec<String> {
        let done: Vec<(String, String)> = self
            .entries
            .lock()
            .unwrap()
            .values()
            .filter(|entry| {
                matches!(entry.task.state, TaskState::Done | TaskState::Failed)
                    && !entry.task.path.is_empty()
            })
            .map(|entry| (entry.task.id.clone(), entry.task.path.clone()))
            .collect();
        done.into_iter()
            // 只认确定的 NotFound；权限等错误不算丢失。
            .filter(|(_, path)| matches!(Path::new(path).try_exists(), Ok(false)))
            .map(|(id, _)| id)
            .collect()
    }

    pub fn get(&self, id: &str) -> Option<DownloadTask> {
        self.entries
            .lock()
            .unwrap()
            .get(id)
            .map(|entry| entry.task.clone())
    }

    pub fn pending_download_preparations(&self) -> Vec<PendingDownloadPreparation> {
        let entries = self.entries.lock().unwrap();
        let mut pending = entries
            .values()
            .filter(|entry| {
                entry.task.state == TaskState::Running
                    && entry.task.phase == TaskPhase::Authorizing
                    && entry.prepared_source_url.is_none()
            })
            .filter_map(|entry| {
                let item = match entry.task.kind {
                    TaskKind::Audio => {
                        let retry = entry
                            .audio_retry
                            .as_ref()
                            .filter(|retry| retry.external_preparation)?;
                        PendingDownloadPreparation::Audio {
                            id: entry.task.id.clone(),
                            attempt: entry.preparation_attempt,
                            platform: entry.task.platform,
                            source: retry.source.clone(),
                            quality: retry.quality,
                        }
                    }
                    TaskKind::Video => {
                        let retry = entry
                            .video_retry
                            .as_ref()
                            .filter(|retry| retry.external_preparation)?;
                        PendingDownloadPreparation::Video {
                            id: entry.task.id.clone(),
                            attempt: entry.preparation_attempt,
                            platform: entry.task.platform,
                            request: retry.request.clone(),
                        }
                    }
                };
                Some((entry.task.created_at, item))
            })
            .collect::<Vec<_>>();
        pending.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.id().cmp(b.1.id())));
        pending.into_iter().map(|(_, item)| item).collect()
    }

    pub fn preparation_is_current(&self, id: &str, attempt: u64) -> bool {
        self.entries.lock().unwrap().get(id).is_some_and(|entry| {
            attempt > 0
                && entry.preparation_attempt == attempt
                && matches!(entry.task.state, TaskState::Running | TaskState::Processing)
                && !matches!(entry.task.phase, TaskPhase::Waiting | TaskPhase::Resolving)
                && entry.prepared_source_url.is_none()
                && (entry
                    .audio_retry
                    .as_ref()
                    .is_some_and(|retry| retry.external_preparation)
                    || entry
                        .video_retry
                        .as_ref()
                        .is_some_and(|retry| retry.external_preparation))
        })
    }

    pub fn video_preparation_request(
        &self,
        id: &str,
        attempt: u64,
    ) -> Option<VideoDownloadRequest> {
        self.entries
            .lock()
            .unwrap()
            .get(id)
            .filter(|entry| entry.preparation_attempt == attempt)
            .and_then(|entry| entry.video_retry.as_ref())
            .filter(|retry| retry.external_preparation)
            .map(|retry| retry.request.clone())
    }

    pub fn attach_prepared_source(&self, id: &str, attempt: u64, url: String) -> Result<()> {
        let mut entries = self.entries.lock().unwrap();
        let entry = entries.get_mut(id).context("任务不存在")?;
        anyhow::ensure!(
            entry
                .audio_retry
                .as_ref()
                .is_some_and(|retry| retry.external_preparation)
                || entry
                    .video_retry
                    .as_ref()
                    .is_some_and(|retry| retry.external_preparation),
            "这条任务不接受外部准备的媒体源"
        );
        anyhow::ensure!(
            attempt > 0
                && entry.preparation_attempt == attempt
                && matches!(entry.task.state, TaskState::Running | TaskState::Processing)
                && entry.prepared_source_url.is_none(),
            "下载准备已经过期，不能替换当前来源"
        );
        entry.prepared_source_url = Some(url);
        Ok(())
    }

    /// 外部挑战失败必须立即落在原任务上，不能只写前端控制台后让任务等满超时。
    pub fn fail_preparation(&self, id: &str, attempt: u64, error: &str) -> Result<DownloadTask> {
        let (task, _changed) = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id).context("任务不存在")?;
            anyhow::ensure!(
                entry
                    .audio_retry
                    .as_ref()
                    .is_some_and(|retry| retry.external_preparation)
                    || entry
                        .video_retry
                        .as_ref()
                        .is_some_and(|retry| retry.external_preparation),
                "这条任务不需要外部媒体准备"
            );
            if attempt == 0
                || entry.preparation_attempt != attempt
                || stops_worker_updates(entry.task.state)
            {
                (entry.task.clone(), false)
            } else {
                entry.cancel.cancel();
                entry.task.state = TaskState::Failed;
                entry.task.phase = TaskPhase::Authorizing;
                entry.task.error = error.to_string();
                entry.task.speed_bps = 0.0;
                entry.task.updated_at = now_secs();
                entry.last_emit = monotonic();
                entry.last_progress = entry.task.progress;
                let task = entry.task.clone();
                self.persist_locked_or_warn(&entries);
                self.hub.publish("download.updated", &task);
                (task, true)
            }
        };
        Ok(task)
    }

    #[cfg(test)]
    fn take_prepared_source_url(&self, id: &str) -> Option<String> {
        self.entries
            .lock()
            .unwrap()
            .get_mut(id)
            .and_then(|entry| entry.prepared_source_url.take())
    }

    /// 整份队列快照。入队/清理之后广播一次，前端才能知道有条目被裁掉了。
    pub fn broadcast_list(&self) {
        self.hub.publish("download.list", &self.list());
    }

    #[cfg(test)]
    fn insert(&self, task: DownloadTask, cancel: CancellationToken) {
        self.insert_with_retry(task, cancel, None, None);
    }

    fn insert_with_retry(
        &self,
        task: DownloadTask,
        cancel: CancellationToken,
        audio_retry: Option<AudioRetry>,
        video_retry: Option<VideoRetry>,
    ) {
        {
            let mut entries = self.entries.lock().unwrap();
            let mut entry = Entry::new(task.clone(), cancel);
            entry.audio_retry = audio_retry;
            entry.video_retry = video_retry;
            entries.insert(task.id.clone(), entry);
            trim_locked(&mut entries);
            self.persist_locked_or_warn(&entries);
        }
        self.hub.publish("download.updated", &task);
    }

    #[cfg(test)]
    fn attach_audio_retry(&self, id: &str, retry: AudioRetry) {
        let mut entries = self.entries.lock().unwrap();
        if let Some(entry) = entries.get_mut(id) {
            entry.audio_retry = Some(retry);
            self.persist_locked_or_warn(&entries);
        }
    }

    #[cfg(test)]
    fn attach_video_retry(&self, id: &str, retry: VideoRetry) {
        let mut entries = self.entries.lock().unwrap();
        if let Some(entry) = entries.get_mut(id) {
            entry.video_retry = Some(retry);
            self.persist_locked_or_warn(&entries);
        }
    }

    fn prepare_audio_retry(
        &self,
        id: &str,
    ) -> Result<(DownloadTask, AudioRetry, CancellationToken, u64)> {
        let (task, retry, cancel, generation) = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id).context("任务不存在")?;
            anyhow::ensure!(entry.task.kind == TaskKind::Audio, "只有歌曲下载支持重试");
            anyhow::ensure!(
                matches!(
                    entry.task.state,
                    TaskState::Queued | TaskState::Paused | TaskState::Failed
                ),
                "只有排队、暂停或失败的任务可以重新开始"
            );
            let retry = entry
                .audio_retry
                .clone()
                .context("这条旧任务没有可用的重试参数")?;
            let cancel = CancellationToken::new();
            entry.cancel.cancel();
            entry.cancel = cancel.clone();
            entry.worker_generation = entry.worker_generation.wrapping_add(1).max(1);
            entry.samples.clear();
            entry.last_emit = monotonic();
            entry.last_progress = 0.0;
            entry.prepared_source_url = None;
            entry.task.state = TaskState::Queued;
            entry.task.phase = TaskPhase::Waiting;
            entry.task.progress = 0.0;
            entry.task.downloaded_bytes = 0;
            entry.task.total_bytes = 0;
            entry.task.speed_bps = 0.0;
            entry.task.path.clear();
            keep_previous_error(&mut entry.task);
            entry.task.track_id = None;
            entry.task.updated_at = now_secs();
            let prepared = (entry.task.clone(), retry, cancel, entry.worker_generation);
            self.persist_locked(&entries)?;
            self.hub.publish("download.updated", &prepared.0);
            prepared
        };
        Ok((task, retry, cancel, generation))
    }

    /// 排队期间改单曲音质：任务 worker 真正开跑时才从这里读取冻结参数，
    /// 因此不会出现 UI 已改成 FLAC、后台仍拿旧 320K 下载的假设置。
    pub fn set_queued_audio_quality(&self, id: &str, quality: Quality) -> Result<DownloadTask> {
        let task = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id).context("任务不存在")?;
            anyhow::ensure!(entry.task.kind == TaskKind::Audio, "这条任务不是歌曲下载");
            anyhow::ensure!(
                matches!(
                    entry.task.state,
                    TaskState::Queued | TaskState::Paused | TaskState::Failed
                ),
                "只有待开始、已暂停或上次失败的歌曲可以改音质"
            );
            let retry = entry
                .audio_retry
                .as_mut()
                .context("这条旧任务没有可用的下载参数")?;
            retry.quality = quality;
            entry.prepared_source_url = None;
            entry.task.quality = quality.as_str().to_string();
            entry.task.updated_at = now_secs();
            let task = entry.task.clone();
            self.persist_locked(&entries)?;
            task
        };
        self.hub.publish("download.updated", &task);
        Ok(task)
    }

    /// 取最新的单曲参数并把 queued → running 放在同一把锁里。
    /// 这样“改单曲音质”和 worker 启动不会互相穿透。
    #[cfg(test)]
    fn start_audio(&self, id: &str) -> Option<AudioRetry> {
        self.start_audio_for(id, None, "")
    }

    fn start_audio_for(
        &self,
        id: &str,
        generation: Option<u64>,
        default_dir: &str,
    ) -> Option<AudioRetry> {
        let (_task, retry) = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id)?;
            if entry.task.state != TaskState::Queued
                || generation.is_some_and(|generation| generation != entry.worker_generation)
            {
                return None;
            }
            entry.follow_default_dir(default_dir);
            let retry = entry.audio_retry.clone()?;
            if retry.external_preparation {
                entry.preparation_attempt = entry.preparation_attempt.saturating_add(1).max(1);
            }
            entry.samples.push_back((monotonic(), 0));
            entry.task.state = TaskState::Running;
            entry.task.phase = if retry.external_preparation {
                TaskPhase::Authorizing
            } else {
                TaskPhase::Resolving
            };
            entry.task.updated_at = now_secs();
            entry.last_emit = monotonic();
            entry.last_progress = entry.task.progress;
            let started = (entry.task.clone(), retry);
            self.persist_locked_or_warn(&entries);
            self.hub.publish("download.updated", &started.0);
            started
        };
        Some(retry)
    }

    fn prepare_video_retry(
        &self,
        id: &str,
    ) -> Result<(DownloadTask, VideoRetry, CancellationToken, u64)> {
        let (task, retry, cancel, generation) = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id).context("任务不存在")?;
            anyhow::ensure!(entry.task.kind == TaskKind::Video, "这条任务不是视频下载");
            anyhow::ensure!(
                matches!(
                    entry.task.state,
                    TaskState::Queued | TaskState::Paused | TaskState::Failed
                ),
                "只有排队、暂停或失败的任务可以重新开始"
            );
            let retry = entry
                .video_retry
                .clone()
                .context("这条旧任务没有可用的重试参数")?;
            let cancel = CancellationToken::new();
            entry.cancel.cancel();
            entry.cancel = cancel.clone();
            entry.worker_generation = entry.worker_generation.wrapping_add(1).max(1);
            entry.samples.clear();
            entry.last_emit = monotonic();
            entry.last_progress = 0.0;
            entry.prepared_source_url = None;
            entry.task.state = TaskState::Queued;
            entry.task.phase = TaskPhase::Waiting;
            entry.task.progress = 0.0;
            entry.task.downloaded_bytes = 0;
            entry.task.total_bytes = 0;
            entry.task.speed_bps = 0.0;
            entry.task.path.clear();
            keep_previous_error(&mut entry.task);
            entry.task.track_id = None;
            entry.task.updated_at = now_secs();
            let prepared = (entry.task.clone(), retry, cancel, entry.worker_generation);
            self.persist_locked(&entries)?;
            self.hub.publish("download.updated", &prepared.0);
            prepared
        };
        Ok((task, retry, cancel, generation))
    }

    pub fn set_pending_video_mode(
        &self,
        id: &str,
        audio_only: bool,
        video_only: bool,
    ) -> Result<DownloadTask> {
        anyhow::ensure!(!(audio_only && video_only), "不能同时选择纯音频和纯视频");
        let task = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id).context("任务不存在")?;
            anyhow::ensure!(
                entry.task.kind == TaskKind::Video && entry.task.platform == Platform::Bilibili,
                "下载内容切换目前仅支持 B 站视频"
            );
            anyhow::ensure!(
                matches!(
                    entry.task.state,
                    TaskState::Queued | TaskState::Paused | TaskState::Failed
                ),
                "只有待开始、已暂停或上次失败的视频可以改下载内容"
            );
            let retry = entry
                .video_retry
                .as_mut()
                .context("这条旧任务没有可用的下载参数")?;
            retry.request.audio_only = audio_only;
            retry.request.video_only = video_only;
            entry.prepared_source_url = None;
            entry.task.video_only = video_only;
            entry.task.quality = if audio_only {
                "audio".to_string()
            } else {
                format!("{}p", retry.request.max_height)
            };
            entry.task.updated_at = now_secs();
            let task = entry.task.clone();
            self.persist_locked(&entries)?;
            task
        };
        self.hub.publish("download.updated", &task);
        Ok(task)
    }

    pub fn set_pending_video_height(&self, id: &str, max_height: i64) -> Result<DownloadTask> {
        anyhow::ensure!((144..=4320).contains(&max_height), "视频画质超出支持范围");
        let task = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id).context("任务不存在")?;
            anyhow::ensure!(entry.task.kind == TaskKind::Video, "这条任务不是视频下载");
            anyhow::ensure!(
                matches!(
                    entry.task.state,
                    TaskState::Queued | TaskState::Paused | TaskState::Failed
                ),
                "只有待开始、已暂停或上次失败的视频可以改画质"
            );
            let retry = entry
                .video_retry
                .as_mut()
                .context("这条旧任务没有可用的下载参数")?;
            anyhow::ensure!(!retry.request.audio_only, "纯音频任务没有视频画质");
            retry.request.max_height = max_height;
            entry.prepared_source_url = None;
            entry.task.quality = format!("{max_height}p");
            entry.task.updated_at = now_secs();
            let task = entry.task.clone();
            self.persist_locked(&entries)?;
            task
        };
        self.hub.publish("download.updated", &task);
        Ok(task)
    }

    #[cfg(test)]
    fn start_video(&self, id: &str) -> Option<VideoRetry> {
        self.start_video_for(id, None, "")
    }

    fn start_video_for(
        &self,
        id: &str,
        generation: Option<u64>,
        default_dir: &str,
    ) -> Option<VideoRetry> {
        let (_task, retry) = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id)?;
            if entry.task.state != TaskState::Queued
                || generation.is_some_and(|generation| generation != entry.worker_generation)
            {
                return None;
            }
            entry.follow_default_dir(default_dir);
            let retry = entry.video_retry.clone()?;
            if retry.external_preparation {
                entry.preparation_attempt = entry.preparation_attempt.saturating_add(1).max(1);
            }
            entry.samples.push_back((monotonic(), 0));
            entry.task.state = TaskState::Running;
            // 视频都先解析元数据。YouTube 分享链接可能只带 url、没有 bvid；等解析
            // 回填出稳定 video id 后再进入 Authorizing，外部 HLS 票据才能与任务严格匹配。
            entry.task.phase = TaskPhase::Resolving;
            entry.task.updated_at = now_secs();
            entry.last_emit = monotonic();
            entry.last_progress = entry.task.progress;
            let started = (entry.task.clone(), retry);
            self.persist_locked_or_warn(&entries);
            self.hub.publish("download.updated", &started.0);
            started
        };
        Some(retry)
    }

    /// 把解析得到的视频身份、展示字段和可重试请求一次性写回。外部准备随后读取
    /// `video_retry.request`，因此 URL-only 入队也能获得与任务绑定的 YouTube HLS 票据。
    #[cfg(test)]
    fn apply_video_resolution(&self, id: &str, info: &VideoInfo) {
        self.apply_video_resolution_for(id, None, info);
    }

    fn apply_video_resolution_for(&self, id: &str, generation: Option<u64>, info: &VideoInfo) {
        {
            let mut entries = self.entries.lock().unwrap();
            let Some(entry) = entries.get_mut(id) else {
                return;
            };
            if generation.is_some_and(|generation| generation != entry.worker_generation)
                || stops_worker_updates(entry.task.state)
            {
                return;
            }
            let placeholder = entry
                .video_retry
                .as_ref()
                .map(|retry| video_placeholder_title(&retry.request));
            let source_key = info.bvid.trim();
            if !source_key.is_empty() {
                entry.task.source_key = source_key.to_string();
                if let Some(retry) = entry.video_retry.as_mut() {
                    retry.request.bvid = source_key.to_string();
                }
            }
            // 入队时搜索结果可能已经盖过标题/封面；解析结果只补空缺，别把好的冲掉。
            if !info.title.is_empty()
                && (entry.task.title.is_empty()
                    || entry.task.title == "未命名"
                    || entry.task.title.starts_with("BV")
                    || placeholder.as_deref() == Some(entry.task.title.as_str()))
            {
                entry.task.title = info.title.clone();
            }
            if entry.task.artist.trim().is_empty() {
                entry.task.artist = info.author.clone();
            }
            if entry.task.cover.trim().is_empty() && !info.cover.trim().is_empty() {
                entry.task.cover = info.cover.clone();
            }
            if entry.task.platform == Platform::Bilibili {
                let page_index = entry
                    .video_retry
                    .as_ref()
                    .map(|retry| retry.request.page_index)
                    .unwrap_or_default();
                let resolved_page = info.pages.get(page_index);
                entry.task.video_page = Some(DownloadVideoPage {
                    index: page_index,
                    count: info.pages.len(),
                    title: resolved_page
                        .map(|page| page.title.clone())
                        .unwrap_or_default(),
                });
                if let Some(retry) = entry.video_retry.as_mut() {
                    retry.request.page_count = info.pages.len();
                    retry.request.page_title = resolved_page
                        .map(|page| page.title.clone())
                        .unwrap_or_default();
                }
            }
            entry.task.updated_at = now_secs();
            entry.last_emit = monotonic();
            entry.last_progress = entry.task.progress;
            let task = entry.task.clone();
            self.persist_locked_or_warn(&entries);
            self.hub.publish("download.updated", &task);
        };
    }

    /// 「开始」除了放行 queued，也要把暂停和能重试的失败媒体一并带上。
    /// 先拍快照再逐条重试，避免在持有 entries 锁时启动异步任务。
    pub fn restartable_ids(&self) -> Vec<String> {
        let entries = self.entries.lock().unwrap();
        let mut ids: Vec<(f64, String)> = entries
            .iter()
            .filter(|(_, entry)| {
                matches!(entry.task.state, TaskState::Paused | TaskState::Failed)
                    && (entry.audio_retry.is_some() || entry.video_retry.is_some())
            })
            .map(|(id, entry)| (entry.task.created_at, id.clone()))
            .collect();
        ids.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
        ids.into_iter().map(|(_, id)| id).collect()
    }

    /// 只改仍在活动中的任务，并把“检查状态 + 修改”放在同一把锁里。
    /// 取消、完成与异步 worker 回调互相竞速时，先落下的终态必须永久胜出。
    fn update_active(
        &self,
        id: &str,
        generation: Option<u64>,
        mutate: impl FnOnce(&mut DownloadTask),
    ) -> Option<DownloadTask> {
        let updated = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id)?;
            if stops_worker_updates(entry.task.state)
                || generation.is_some_and(|generation| generation != entry.worker_generation)
            {
                return None;
            }
            mutate(&mut entry.task);
            entry.task.updated_at = now_secs();
            entry.last_emit = monotonic();
            entry.last_progress = entry.task.progress;
            let task = entry.task.clone();
            self.persist_locked_or_warn(&entries);
            self.hub.publish("download.updated", &task);
            task
        };
        Some(updated)
    }

    /// 落到终态。已经是终态的不再改——否则下载完成的那一瞬间收到取消
    /// 会把"完成"覆盖成"已取消"。
    #[cfg(test)]
    fn settle(&self, id: &str, state: TaskState, error: &str) -> Option<DownloadTask> {
        self.settle_for(id, None, state, error)
    }

    fn settle_for(
        &self,
        id: &str,
        generation: Option<u64>,
        state: TaskState,
        error: &str,
    ) -> Option<DownloadTask> {
        let updated = self.update_active(id, generation, |task| {
            task.state = state;
            if state == TaskState::Done {
                task.phase = TaskPhase::Completed;
            }
            task.error = error.to_string();
            task.speed_bps = 0.0;
        });
        if let Some(task) = &updated {
            self.record_terminal(task);
        }
        updated
    }

    /// 任务开跑：记一个零点采样，滑窗才有起点。
    #[cfg(test)]
    fn start(&self, id: &str, phase: TaskPhase) {
        let updated = {
            let mut entries = self.entries.lock().unwrap();
            let Some(entry) = entries.get_mut(id) else {
                return;
            };
            // 取消与 worker 拿到并发令牌可能同时发生。终态一旦落下，迟到的
            // worker 绝不能再把它翻回 running。
            if stops_worker_updates(entry.task.state) {
                return;
            }
            entry.samples.push_back((monotonic(), 0));
            entry.task.state = TaskState::Running;
            entry.task.phase = phase;
            entry.task.updated_at = now_secs();
            entry.last_emit = monotonic();
            entry.last_progress = entry.task.progress;
            let task = entry.task.clone();
            self.persist_locked_or_warn(&entries);
            task
        };
        self.hub.publish("download.updated", &updated);
    }

    #[cfg(test)]
    fn phase(&self, id: &str, phase: TaskPhase) {
        self.update_active(id, None, |task| task.phase = phase);
    }

    /// provider 的下载循环每收到一块就调一次：更新字节数和速度，广播则要过节流。
    #[cfg(test)]
    fn progress(&self, id: &str, downloaded: u64, total: u64) {
        self.progress_inner(id, None, None, downloaded, total);
    }

    /// 外部准备的进度还要绑定尝试代号；旧请求即使在暂停/重试后迟到，也不能把
    /// 新任务的字节数和阶段改回去。
    pub(crate) fn preparation_progress(&self, id: &str, attempt: u64, downloaded: u64, total: u64) {
        self.progress_inner(id, None, Some(attempt), downloaded, total);
    }

    fn progress_inner(
        &self,
        id: &str,
        generation: Option<u64>,
        attempt: Option<u64>,
        downloaded: u64,
        total: u64,
    ) {
        {
            let mut entries = self.entries.lock().unwrap();
            let Some(entry) = entries.get_mut(id) else {
                return;
            };
            if generation.is_some_and(|generation| generation != entry.worker_generation) {
                return;
            }
            if attempt.is_some_and(|attempt| attempt == 0 || entry.preparation_attempt != attempt) {
                return;
            }
            // 网络 future 收到取消后仍可能交付最后一个已经到达的 chunk。
            // 已取消是单向终态，迟到的进度只能丢弃，不能复活任务。
            if stops_worker_updates(entry.task.state) {
                return;
            }
            let now = monotonic();
            // 解析 / 授权结束后第一次 report 往往是 (0, unknown)。字节没有前进，
            // 但阶段已经真实切到下载；这条事件必须绕过 250ms / 1% 的进度节流。
            let entered_downloading = entry.task.state != TaskState::Running
                || entry.task.phase != TaskPhase::Downloading;
            entry.task.downloaded_bytes = downloaded;
            entry.task.state = TaskState::Running;
            entry.task.phase = TaskPhase::Downloading;
            if total > 0 {
                entry.task.total_bytes = total;
            }
            entry.task.progress = if total > 0 {
                (downloaded as f64 / total as f64).min(1.0)
            } else {
                0.0
            };
            // DASH 的最后一个字节只代表音/视频流已到齐；之后仍可能要让 FFmpeg
            // 合并（或按设置转码）、原子落盘、移入目标目录并入库。以前 UI 在这段
            // 时间继续写「下载中 100%」，看起来像卡死。总量已知且收齐就立刻切相位。
            let entered_processing =
                total > 0 && downloaded >= total && entry.task.state == TaskState::Running;
            if entered_processing {
                entry.task.state = TaskState::Processing;
                entry.task.phase = TaskPhase::PostProcessing;
                entry.task.speed_bps = 0.0;
            }
            entry.samples.push_back((now, downloaded));
            if entry.samples.len() > SPEED_SAMPLES {
                entry.samples.pop_front();
            }
            entry.task.speed_bps = window_speed(&mut entry.samples, now);
            entry.task.updated_at = now_secs();

            let due = entered_downloading
                || entered_processing
                || now - entry.last_emit >= PROGRESS_MIN_INTERVAL
                || entry.task.progress - entry.last_progress >= PROGRESS_MIN_DELTA;
            if !due {
                return;
            }
            entry.last_emit = now;
            entry.last_progress = entry.task.progress;
            let payload = entry.task.clone();
            self.hub.publish("download.updated", &payload);
        };
    }

    /// 下载完成的收尾：进度顶到 1、速度归零，并用最终文件纠正体积与音质显示。
    ///
    /// 已经落到终态的不再改：取消是在下载循环的**下一次**回调才生效的，
    /// 「点了取消 → 最后一块正好下完」这条时序会把「已取消」翻回「已完成」。
    #[cfg(test)]
    fn finish(&self, id: &str, path: &std::path::Path, track_id: Option<i64>) {
        self.finish_file(id, None, path, TaskState::Done, "", track_id);
    }

    /// 文件已经落盘，但写进曲库失败：必须保留成品路径并明确标失败。
    ///
    /// 旧逻辑仍调用 `finish(..., None)`，右栏因此显示「完成」，左表却永远没有对应
    /// 曲目——正是最像“视频消失了”的状态。下载成功和入库成功是两段结果，目标
    /// 文件夹下载只有两段都成功才能标 Done。
    #[cfg(test)]
    fn fail_after_download(&self, id: &str, path: &std::path::Path, error: &str) {
        self.finish_file(id, None, path, TaskState::Failed, error, None);
    }

    fn finish_file(
        &self,
        id: &str,
        generation: Option<u64>,
        path: &std::path::Path,
        state: TaskState,
        error: &str,
        track_id: Option<i64>,
    ) -> bool {
        let size = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
        let suffix = path
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase();
        let updated = self.update_active(id, generation, |task| {
            task.state = state;
            if state == TaskState::Done {
                task.phase = TaskPhase::Completed;
            }
            task.progress = if state == TaskState::Done {
                1.0
            } else {
                task.progress
            };
            // 收尾还挂着最后一次的瞬时速度的话，完成的条目会一直显示 "3.2 MB/s"
            task.speed_bps = 0.0;
            task.path = path.to_string_lossy().into_owned();
            task.error = error.to_string();
            task.track_id = track_id;
            if size > 0 {
                task.downloaded_bytes = size;
                // 下载流可能在收尾时无损重封装（YTM WebM -> Ogg Opus）或转码；
                // 完成行显示的是成品体积，不能继续拿源容器大小当分母。
                task.total_bytes = if task.kind == TaskKind::Audio {
                    size
                } else {
                    task.total_bytes.max(size)
                };
            }
            // provider 可能因为版权降级了音质，用最终文件后缀纠正显示值
            if task.kind == TaskKind::Audio
                && matches!(
                    suffix.as_str(),
                    "flac" | "mp3" | "m4a" | "wav" | "aac" | "ogg" | "opus" | "mp4"
                )
            {
                task.quality = suffix.clone();
            }
        });
        if let Some(task) = &updated {
            self.record_terminal(task);
        }
        updated.is_some()
    }

    pub fn cancel(&self, id: &str) -> Option<DownloadTask> {
        // 还没开始的任务没有产生文件、网络请求或进度，“取消”它就是从待办里
        // 删掉，不应留下一条假的历史记录。先移出 map 再广播，等待闸门的 worker
        // 会被 token 唤醒并自行退出，之后的 settle 找不到 entry 也不会把它加回来。
        let removed_queued = {
            let mut entries = self.entries.lock().unwrap();
            match entries.get(id) {
                Some(entry) if entry.task.state == TaskState::Queued => {
                    let entry = entries.remove(id)?;
                    entry.cancel.cancel();
                    let task = entry.task;
                    self.persist_locked_or_warn(&entries);
                    Some(task)
                }
                _ => None,
            }
        };
        if let Some(task) = removed_queued {
            self.broadcast_list();
            return Some(task);
        }

        let task = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get_mut(id)?;
            if is_terminal(entry.task.state) {
                return Some(entry.task.clone());
            }
            entry.cancel.cancel();
            entry.task.state = TaskState::Canceled;
            entry.task.error = "已取消".into();
            entry.task.speed_bps = 0.0;
            entry.task.updated_at = now_secs();
            let task = entry.task.clone();
            self.persist_locked_or_warn(&entries);
            self.hub.publish("download.updated", &task);
            task
        };
        self.record_terminal(&task);
        Some(task)
    }

    /// 一次性取消整份活动队列。
    ///
    /// 不能让前端对每一行各发一个请求：那样清单会在 N 个请求之间不断变化，
    /// 刚入队或刚转入 processing 的任务很容易漏掉。queued 直接移除；已经持有
    /// 网络流/FFmpeg 的任务触发 token，并保留一条 canceled 记录供用户确认结果。
    pub fn cancel_all(&self) -> usize {
        let (count, updated) = {
            let mut entries = self.entries.lock().unwrap();
            let mut queued = Vec::new();
            let mut updated = Vec::new();
            for (id, entry) in entries.iter_mut() {
                match entry.task.state {
                    TaskState::Queued => {
                        entry.cancel.cancel();
                        queued.push(id.clone());
                    }
                    TaskState::Running | TaskState::Processing => {
                        entry.cancel.cancel();
                        entry.task.state = TaskState::Canceled;
                        entry.task.error = "已取消".into();
                        entry.task.speed_bps = 0.0;
                        entry.task.updated_at = now_secs();
                        updated.push(entry.task.clone());
                    }
                    TaskState::Paused
                    | TaskState::Done
                    | TaskState::Failed
                    | TaskState::Canceled => {}
                }
            }
            for id in &queued {
                entries.remove(id);
            }
            self.persist_locked_or_warn(&entries);
            (queued.len() + updated.len(), updated)
        };
        for task in updated {
            self.hub.publish("download.updated", &task);
            self.record_terminal(&task);
        }
        self.broadcast_list();
        count
    }

    /// 暂停整批尚未完成的任务。包括正在传输/处理的项目，也包括已经被「开始」
    /// 放行但还在等待并发令牌的 queued 项；否则前几首停下后，后面的会继续启动。
    ///
    /// Paused 会挡住旧 worker 的迟到回调。下一次「开始」使用每条 Entry 中冻结的
    /// retry 参数创建新 worker，因此不会把“暂停”伪装成不可恢复的“取消”。
    pub fn pause_all(&self) -> usize {
        let updated = {
            let mut entries = self.entries.lock().unwrap();
            let mut updated = Vec::new();
            for entry in entries.values_mut() {
                if !matches!(
                    entry.task.state,
                    TaskState::Queued | TaskState::Running | TaskState::Processing
                ) {
                    continue;
                }
                entry.cancel.cancel();
                entry.prepared_source_url = None;
                entry.task.state = TaskState::Paused;
                entry.task.phase = TaskPhase::Waiting;
                entry.task.speed_bps = 0.0;
                entry.task.error.clear();
                entry.task.updated_at = now_secs();
                updated.push(entry.task.clone());
            }
            self.persist_locked_or_warn(&entries);
            for task in &updated {
                self.hub.publish("download.updated", task);
            }
            updated
        };
        if !updated.is_empty() {
            self.broadcast_list();
        }
        updated.len()
    }

    /// Explicit removal is durable before it becomes visible; never touch downloaded files.
    pub fn clear_task(&self, id: &str) -> Result<()> {
        {
            let mut entries = self.entries.lock().unwrap();
            let Some(entry) = entries.remove(id) else { return Ok(()) };
            if let Err(error) = self.persist_locked(&entries) {
                entries.insert(id.to_owned(), entry);
                return Err(error);
            }
            entry.cancel.cancel();
            // Late worker updates cannot resurrect a removed entry.
        }
        self.broadcast_list();
        Ok(())
    }

    /// 只移除一条已结束任务。用于清理某次导出记录，不能误伤同队列中的其他任务。
    pub fn remove_finished(&self, id: &str) -> Option<DownloadTask> {
        let removed = {
            let mut entries = self.entries.lock().unwrap();
            let entry = entries.get(id)?;
            if !is_terminal(entry.task.state) && entry.task.state != TaskState::Paused {
                return None;
            }
            let removed = entries.remove(id).map(|entry| entry.task);
            self.persist_locked_or_warn(&entries);
            removed
        };
        self.broadcast_list();
        removed
    }

    /// 「历史」视图的清记录：只移除已完成和已取消的记录，返回移除几条；不删除文件。
    ///
    /// 失败任务仍在下载队列里等重试，queued / paused / running / processing 更不能动。
    /// 先写 journal 再生效：写不进去（包括只读 journal）就把记录放回去并报错，
    /// 免得界面上清掉了、重启后又冒出来，也不会动只读的原文件。
    pub fn clear_history(&self) -> Result<usize> {
        let removed = {
            let mut entries = self.entries.lock().unwrap();
            let ids: Vec<String> = entries
                .iter()
                .filter(|(_, entry)| matches!(entry.task.state, TaskState::Done | TaskState::Canceled))
                .map(|(id, _)| id.clone())
                .collect();
            if ids.is_empty() {
                return Ok(0);
            }
            let removed: Vec<(String, Entry)> =
                ids.iter().filter_map(|id| entries.remove_entry(id)).collect();
            if let Err(error) = self.persist_locked(&entries) {
                entries.extend(removed);
                return Err(error);
            }
            removed.len()
        };
        self.broadcast_list();
        Ok(removed)
    }

    /// 清掉所有当前没有在执行的任务，返回清掉几条。
    ///
    /// 队列里的失败项仍是一首待下载的歌，只带着“上次下载失败”的状态；
    /// 因而「清理」既要移除这些失败/已结束记录，也要移除尚未开始的 queued。
    /// 正在下载或处理的任务不受影响。
    pub fn clear_inactive(&self) -> usize {
        let removed = {
            let mut entries = self.entries.lock().unwrap();
            let before = entries.len();
            entries.retain(|_, entry| {
                let keep = matches!(entry.task.state, TaskState::Running | TaskState::Processing);
                if !keep {
                    // queued worker 可能还在等显式 start；移出 map 前先唤醒它退出。
                    entry.cancel.cancel();
                }
                keep
            });
            self.persist_locked_or_warn(&entries);
            before - entries.len()
        };
        self.broadcast_list();
        removed
    }
}

/// 超出上限时从最老的**终态**任务开始丢；全都在跑就一条都不丢。
fn trim_locked(entries: &mut BTreeMap<String, Entry>) {
    while entries.len() > MAX_HISTORY {
        let oldest = entries
            .iter()
            .filter(|(_, entry)| is_terminal(entry.task.state))
            .min_by(|a, b| a.1.task.created_at.total_cmp(&b.1.task.created_at))
            .map(|(id, _)| id.clone());
        let Some(oldest) = oldest else {
            return;
        };
        entries.remove(&oldest);
    }
}

/// 「自动下载」关着时任务停在 `queued`，等开关拨开再往下走。
/// 返回 `false` 表示还没轮到就被取消了。
async fn wait_until_started(
    manager: &DownloadManager,
    cancel: &CancellationToken,
    queued_generation: u64,
    allow_auto_start: bool,
) -> bool {
    // 先订阅再判断：反过来的话，两步之间拨开的开关会漏掉，任务永远醒不过来
    let mut rx = manager.auto_start.subscribe();
    let mut start_rx = manager.start_generation.subscribe();
    loop {
        if cancel.is_cancelled() {
            return false;
        }
        if allow_auto_start && *rx.borrow_and_update() {
            return true;
        }
        if *start_rx.borrow_and_update() > queued_generation {
            return true;
        }
        tokio::select! {
            _ = cancel.cancelled() => return false,
            changed = rx.changed() => {
                if changed.is_err() {
                    return false;
                }
            }
            changed = start_rx.changed() => {
                if changed.is_err() {
                    return false;
                }
            }
        }
    }
}

/// 等下载并发令牌时也响应取消。单纯在拿到令牌后检查 token 会让一个已取消的
/// 大歌单 worker 继续在信号量里排很久，占着任务和 future 不退出。
async fn acquire_download_permit(
    manager: &DownloadManager,
    cancel: &CancellationToken,
) -> Option<OwnedSemaphorePermit> {
    let permits = manager.permits();
    tokio::select! {
        biased;
        _ = cancel.cancelled() => None,
        permit = permits.acquire_owned() => permit.ok(),
    }
}

async fn acquire_ordered_download_permit(
    manager: &DownloadManager,
    id: &str,
    generation: u64,
    cancel: &CancellationToken,
) -> Option<OwnedSemaphorePermit> {
    if manager.in_cli_lane(id) {
        let permits = manager.cli_permits.clone();
        return tokio::select! {
            biased;
            _ = cancel.cancelled() => None,
            permit = permits.acquire_owned() => permit.ok(),
        };
    }
    let mut changed = manager.admission_changed.subscribe();
    loop {
        if cancel.is_cancelled() { return None; }
        if manager.first_admitted(id, generation) {
            let permit = acquire_download_permit(manager, cancel).await?;
            // An earlier retry may have joined while all concurrent slots were occupied.
            if manager.first_admitted(id, generation) { return Some(permit); }
            drop(permit);
            continue;
        }
        tokio::select! {
            _ = cancel.cancelled() => return None,
            result = changed.changed() => { if result.is_err() { return None; } }
        }
    }
}

/// 需要外部挑战的 Provider 必须等适配器提交一次性媒体源；任务已经可见并处于
/// authorizing，相同等待/取消/超时语义不再散落在平台分支里。
async fn wait_for_prepared_source(worker: &DownloadAttempt, cancel: &CancellationToken) -> bool {
    // A protected YTM source is now materialized by one uninterrupted GVS transfer before the
    // provider consumes its local file. Long mixes must not time out while progress is advancing.
    const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10 * 60);
    let mut last_activity = tokio::time::Instant::now();
    let mut last_downloaded = 0_u64;
    loop {
        if cancel.is_cancelled() || !worker.current() {
            return false;
        }
        if worker.peek_prepared_source_url().is_some() {
            return true;
        }
        if let Some(task) = worker.manager.get(&worker.id) {
            if task.downloaded_bytes > last_downloaded {
                last_downloaded = task.downloaded_bytes;
                last_activity = tokio::time::Instant::now();
            }
        }
        if tokio::time::Instant::now().duration_since(last_activity) >= TIMEOUT {
            return false;
        }
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return false,
            _ = tokio::time::sleep(std::time::Duration::from_millis(200)) => {}
        }
    }
}

fn new_task(
    kind: TaskKind,
    platform: Platform,
    source_key: String,
    title: &str,
    artist: &str,
    quality: String,
    dest_dir: String,
    output_dir: String,
    cover: String,
) -> DownloadTask {
    let now = now_secs();
    DownloadTask {
        id: new_id(),
        kind,
        platform,
        source_key,
        // 空标题在队列面板上就是一行空白，用户认不出这是哪一条
        title: if title.is_empty() {
            "未命名".to_string()
        } else {
            title.to_string()
        },
        artist: artist.to_string(),
        quality,
        state: TaskState::Queued,
        phase: TaskPhase::Waiting,
        progress: 0.0,
        downloaded_bytes: 0,
        total_bytes: 0,
        speed_bps: 0.0,
        path: String::new(),
        error: String::new(),
        previous_error: String::new(),
        track_id: None,
        dest_dir,
        output_dir,
        cover,
        video_page: None,
        video_only: false,
        created_at: now,
        updated_at: now,
    }
}

/// 下载启动前验证目标仍在线且真正可写。
///
/// 尤其不能在这里 create_dir_all：macOS/Linux 的移动盘被拔掉后，原挂载点路径
/// 可能仍可在内置盘上重建，结果用户明明选了 U 盘，文件却悄悄写进系统盘。
pub fn validate_download_target(dest: &Path) -> Result<(), String> {
    if !dest.is_dir() {
        return Err(format!("下载文件夹不存在或设备未连接：{}", dest.display()));
    }
    let probe = dest.join(format!(
        ".kdj-write-test-{}-{:08x}.tmp",
        std::process::id(),
        rand::random::<u32>()
    ));
    let result = (|| -> std::io::Result<()> {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&probe)?;
        file.write_all(b"KDJ")?;
        file.flush()
    })();
    let _ = std::fs::remove_file(&probe);
    result.map_err(|err| format!("下载文件夹不可写：{}（{err}）", dest.display()))
}

/// provider 写进当前默认下载目录；任务指定了别的文件夹，或开跑后默认目录又变了，
/// 就把成品移到任务开跑时确定的目录。目标路径在 HTTP 边界或配置读取时已经校验过来源。
fn relocate_download(path: &Path, dest_dir: &str) -> Result<PathBuf, String> {
    let dest = PathBuf::from(dest_dir.trim());
    validate_download_target(&dest)?;
    if path.parent() == Some(dest.as_path()) {
        return Ok(path.to_path_buf());
    }
    kdj_library::folders::move_file(path, &dest).map_err(|err| format!("{err:#}"))
}

/// 入队请求里「下到哪里」的三样，见 `DownloadRequest` 的同名字段。
pub struct DownloadPlace {
    pub dest_dir: String,
    pub follow_default_dir: bool,
    pub folder: String,
}

/// 入队时的成品目录和清洗后的歌单名。指定了文件夹就用它，不分歌单；否则是默认下载文件夹，
/// 从歌单下载的再进以歌单命名的子文件夹。歌单名清洗后为空就不分。
fn resolve_output_dir(dest_dir: &str, folder: &str, default_dir: &str) -> (String, String) {
    if !dest_dir.trim().is_empty() {
        return (dest_dir.to_string(), String::new());
    }
    let folder = kdj_core::paths::sanitize_filename_value(folder, "");
    (default_output_dir(default_dir, &folder), folder)
}

/// 跟随默认下载文件夹的任务的成品目录。入队、改默认文件夹、开跑和重试都用它算。
fn default_output_dir(default_dir: &str, folder: &str) -> String {
    if folder.is_empty() {
        default_dir.to_string()
    } else {
        Path::new(default_dir).join(folder).to_string_lossy().into_owned()
    }
}

/// 歌单子文件夹在开跑时才建，免得排着没下的任务先留下空文件夹。
/// 只建最后一层：下载文件夹本身不在了（设备未连接），由随后的校验报出来。
fn create_playlist_folder(dest_dir: &str, folder: &str) {
    if !folder.is_empty() {
        let _ = std::fs::create_dir(dest_dir);
    }
}

/// 建一条音频下载任务并在后台跑。
pub fn enqueue_audio(
    state: Arc<AppState>,
    manager: Arc<DownloadManager>,
    source: SongSource,
    quality: Quality,
    analyze: bool,
    place: DownloadPlace,
    hold: bool,
) -> DownloadTask {
    let external_preparation = state
        .provider(source.platform)
        .is_some_and(|provider| provider.capabilities().external_download_preparation);
    let (output_dir, folder) = resolve_output_dir(
        &place.dest_dir,
        &place.folder,
        &state.config.download_dir().to_string_lossy(),
    );
    let task = new_task(
        TaskKind::Audio,
        source.platform,
        source.key.clone(),
        &source.title,
        &source.artist_text(),
        quality.as_str().to_string(),
        place.dest_dir,
        output_dir.clone(),
        source.cover.clone(),
    );
    let cancel = CancellationToken::new();
    manager.insert_with_retry(
        task.clone(),
        cancel.clone(),
        Some(AudioRetry {
            source: source.clone(),
            quality,
            analyze,
            dest_dir: output_dir.clone(),
            follow_default_dir: place.follow_default_dir,
            folder,
            external_preparation,
        }),
        None,
    );
    let queued_generation = manager.start_generation();

    let id = task.id.clone();
    manager.register_admission(&task.id, 1, queued_generation, !hold, false);
    tokio::spawn(async move {
        run_audio(
            state,
            manager,
            id,
            cancel,
            1,
            queued_generation,
            !hold,
            false,
        )
        .await;
    });
    task
}

/// 用原任务冻结的来源、音质和目标目录重新执行一条失败的歌曲下载。
/// 沿用任务 id，前端不需要先删旧行再插新行；用户主动点击重试时立即开始，
/// 不受“自动下载”开关影响。
pub fn retry_audio(
    state: Arc<AppState>,
    manager: Arc<DownloadManager>,
    id: &str,
) -> Result<DownloadTask> {
    let (task, _retry, cancel, worker_generation) = manager.prepare_audio_retry(id)?;
    let task_id = task.id.clone();
    let queued_generation = manager.start_generation();
    manager.register_admission(&task.id, worker_generation, queued_generation, true, true);
    tokio::spawn(async move {
        run_audio(
            state,
            manager,
            task_id,
            cancel,
            worker_generation,
            queued_generation,
            true,
            true,
        )
        .await;
    });
    Ok(task)
}

/// 用原任务冻结的视频参数重新执行失败项，并沿用原 id/排序位置。
pub fn retry_video(
    state: Arc<AppState>,
    manager: Arc<DownloadManager>,
    id: &str,
) -> Result<DownloadTask> {
    let (task, _retry, cancel, worker_generation) = manager.prepare_video_retry(id)?;
    let task_id = task.id.clone();
    let queued_generation = manager.start_generation();
    manager.register_admission(&task.id, worker_generation, queued_generation, true, true);
    tokio::spawn(async move {
        run_video(
            state,
            manager,
            task_id,
            cancel,
            worker_generation,
            queued_generation,
            true,
            true,
        )
        .await;
    });
    Ok(task)
}

/// 单条重试的统一入口；行内“重试”和队列“开始”都走同一套状态重置。
pub fn retry_task(
    state: Arc<AppState>,
    manager: Arc<DownloadManager>,
    id: &str,
) -> Result<DownloadTask> {
    match manager.get(id).context("任务不存在")?.kind {
        TaskKind::Audio => retry_audio(state, manager, id),
        TaskKind::Video => retry_video(state, manager, id),
    }
}

/// 重新开始当前快照里所有暂停或可重试的失败媒体。单条可能被另一个点击抢先，
/// 这种竞态直接跳过即可，其余任务仍照常启动。
pub fn restart_inactive_tasks(state: Arc<AppState>, manager: Arc<DownloadManager>) -> usize {
    // Register the complete start snapshot before any retry can claim a slot.
    let batch = manager.admission_batch.lock().unwrap();
    let retried = manager
        .restartable_ids()
        .into_iter()
        .filter(|id| retry_task(state.clone(), manager.clone(), id).is_ok())
        .count();
    manager.release_queued();
    drop(batch);
    manager.wake_admission();
    retried
}

/// Start only the named tasks, preserving the user's held queue and admission order.
pub fn start_tasks(state: Arc<AppState>, manager: Arc<DownloadManager>, ids: &[String]) -> usize {
    let batch = manager.admission_batch.lock().unwrap();
    let started = ids.iter()
        .filter(|id| retry_task(state.clone(), manager.clone(), id).is_ok())
        .count();
    drop(batch);
    manager.wake_admission();
    started
}

#[allow(clippy::too_many_arguments)]
async fn run_audio(
    state: Arc<AppState>,
    manager: Arc<DownloadManager>,
    id: String,
    cancel: CancellationToken,
    worker_generation: u64,
    queued_generation: u64,
    allow_auto_start: bool,
    start_immediately: bool,
) {
    let _admission_wake = AdmissionWake(manager.clone());
    if !start_immediately
        && !wait_until_started(&manager, &cancel, queued_generation, allow_auto_start).await
    {
        return;
    }
    let Some(_permit) = acquire_ordered_download_permit(&manager, &id, worker_generation, &cancel).await else {
        return;
    };
    if cancel.is_cancelled() {
        return;
    }
    let default_dir = state.config.download_dir().to_string_lossy().into_owned();
    let Some(retry) = manager.start_audio_for(&id, Some(worker_generation), &default_dir) else {
        return;
    };
    manager.wake_admission();
    let worker = DownloadAttempt {
        manager: Arc::clone(&manager),
        id: id.clone(),
        generation: worker_generation,
    };
    let AudioRetry {
        source,
        quality,
        analyze,
        dest_dir,
        folder,
        external_preparation,
        ..
    } = retry;
    create_playlist_folder(&dest_dir, &folder);
    if let Err(message) = validate_download_target(Path::new(&dest_dir)) {
        worker.settle(TaskState::Failed, &message);
        return;
    }
    if external_preparation && !wait_for_prepared_source(&worker, &cancel).await {
        if cancel.is_cancelled() || !worker.current() {
            worker.settle(TaskState::Canceled, "已取消");
        } else {
            worker.settle(TaskState::Failed, "下载来源未及时就绪，请重试");
        }
        return;
    }
    worker.phase(if external_preparation {
        // YTM 的受保护来源在准备路由里已经按真实网络字节完整落盘；provider
        // 接下来只做容器整理/搬运，不能让 UI 从 100% 又退回“解析中”。
        TaskPhase::PostProcessing
    } else {
        TaskPhase::Resolving
    });
    let Some(provider) = state.provider(source.platform).cloned() else {
        worker.settle(
            TaskState::Failed,
            &format!("平台 {} 不可用（provider 未加载）", source.platform),
        );
        return;
    };

    // 进度回调跨线程：闭包捕获 Arc 后在 provider 的下载循环里被调用
    let progress_worker = worker.clone();
    let progress = Arc::new(move |downloaded: u64, total: u64| {
        progress_worker.progress(downloaded, total);
    });

    let prepared_source_url = worker.take_prepared_source_url();
    let job = DownloadJob::new(&source, quality)
        .with_cancel(cancel.clone())
        .with_progress(progress)
        .with_prepared_source_url(prepared_source_url.as_deref());
    // Provider 的解析阶段通常在等一个平台 HTTP 请求，未必有自己的取消检查点。
    // 直接等它返回会继续占住下载并发；在任务层竞速 token，取消即可丢弃请求 future。
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            worker.settle(TaskState::Canceled, "已取消");
            return;
        }
        result = provider.download(job) => result,
    };

    match result {
        // 取消是协作式的，provider 有可能在收到取消之前就把最后一块下完了。
        // 这时候不能当成成功：那样队列里会从「已取消」跳回「已完成」，
        // 而且这首歌还会被入库——用户点的明明是取消。
        Ok(_) if cancel.is_cancelled() || !worker.current() => {
            worker.settle(TaskState::Canceled, "已取消");
        }
        Ok(path) => {
            worker.phase(TaskPhase::Relocating);
            let path = match worker.commit(|| relocate_download(&path, &dest_dir)) {
                None => return,
                Some(Ok(path)) => path,
                Some(Err(message)) => {
                    worker.settle(
                        TaskState::Failed,
                        &format!("已下载但移入目标文件夹失败：{message}"),
                    );
                    return;
                }
            };
            if cancel.is_cancelled() || !worker.current() {
                worker.settle(TaskState::Canceled, "已取消");
                return;
            }
            // 音频已经完整落到目标目录，先释放下载并发槽。歌词接口可能很慢，
            // 不该让网络取词占住一个下载名额、挡住队列里的下一首。
            drop(_permit);

            // 歌词很小，下载完成后一律按精确平台 key 缓存，不再受设置开关控制。
            // 歌曲本体已经完成后，歌词失败只记日志，不影响下载任务成功。
            worker.phase(TaskPhase::PostProcessing);
            let lyric = tokio::select! {
                biased;
                _ = cancel.cancelled() => {
                    worker.settle(TaskState::Canceled, "已取消");
                    return;
                }
                lyric = provider.lyric(&source.key) => lyric,
            };
            match lyric {
                Ok(Some(text)) => {
                    if !crate::lyrics::lyric_timeline_compatible(
                        source.duration,
                        &text.lrc,
                        &text.word_lrc,
                    ) {
                        tracing::warn!(
                            task_id = %id,
                            platform = source.platform.as_str(),
                            source_duration_seconds = source.duration.unwrap_or_default(),
                            "下载后的歌词时间轴超出音频时长，跳过缓存"
                        );
                    } else {
                        let cached = kdj_library::folders::StoredLyrics {
                            lrc: text.lrc,
                            word_lrc: text.word_lrc,
                            translated_lrc: text.translated_lrc,
                            romaji_lrc: text.romaji_lrc,
                            platform: source.platform.as_str().to_string(),
                            key: source.key.clone(),
                            title: source.title.clone(),
                            artist: source.artist_text(),
                            score: 1.0,
                        };
                        let Some(result) = worker.commit(|| {
                            kdj_library::folders::write_lyrics_cache(
                                &path,
                                source.platform.as_str(),
                                &source.key,
                                &cached,
                            )
                        }) else {
                            return;
                        };
                        if let Err(err) = result {
                            tracing::warn!(
                                task_id = %id,
                                platform = source.platform.as_str(),
                                failure_kind = safe_failure_kind(&format!("{err:#}")),
                                "下载后写歌词失败"
                            );
                        }
                    }
                }
                Ok(None) => {}
                Err(err) => tracing::warn!(
                    task_id = %id,
                    platform = source.platform.as_str(),
                    failure_kind = safe_failure_kind(&format!("{err:#}")),
                    "下载后取歌词失败"
                ),
            }
            if cancel.is_cancelled() || !worker.current() {
                worker.settle(TaskState::Canceled, "已取消");
                return;
            }
            // 下载完立刻入库，并把来源信息带上，这样曲库里能看出这首是从哪来的
            worker.phase(TaskPhase::Importing);
            let track_id = match worker.commit(|| {
                state
                    .library
                    .upsert_file(&path, source.platform.as_str(), &source.key)
            }) {
                None => return,
                Some(Ok(id)) => id,
                Some(Err(err)) => {
                    let message = format!("文件已下载，但加入曲库失败：{err:#}");
                    worker.fail_after_download(&path, &message);
                    return;
                }
            };
            if !worker.finish(&path, Some(track_id)) {
                return;
            }
            state.hub.publish_library_updated(&[track_id]);
            if analyze {
                match state.library.pending_analysis_ids(Some(&[track_id]), false) {
                    Ok(pending) if !pending.is_empty() => {
                        // 下载完顺手分析是后台活，「停止分析」应该停得掉
                        crate::jobs::spawn_analysis(state.clone(), pending, false);
                    }
                    Ok(_) => {}
                    Err(err) => tracing::warn!(
                        task_id = %id,
                        failure_kind = safe_failure_kind(&format!("{err:#}")),
                        "取待分析队列失败"
                    ),
                }
            }
        }
        Err(err) if cancel.is_cancelled() => {
            tracing::debug!(
                task_id = %id,
                failure_kind = safe_failure_kind(&format!("{err:#}")),
                "下载已取消"
            );
            worker.settle(TaskState::Canceled, "已取消");
        }
        Err(err) => {
            let message = format!("{err:#}");
            // 失败原因走 settle → download.updated，队列面板就地显示；
            // 没有任何浮层通知，这里不再另发事件
            worker.settle(TaskState::Failed, &message);
        }
    }
}

/// 入队时先挂什么标题。真名要发一次网络请求才知道，不能让 HTTP 请求等它。
///
/// 和 Python 的 `request.bvid or request.url or "视频"` 一致：**BV 号优先**，
/// 因为分享链接那一长串在队列面板上根本看不出是哪个视频。
fn video_placeholder_title(req: &VideoDownloadRequest) -> String {
    for candidate in [req.bvid.trim(), req.url.trim()] {
        if !candidate.is_empty() {
            return candidate.to_string();
        }
    }
    "视频".to_string()
}

fn local_youtube_hls_ticket(value: &str) -> Option<String> {
    let url = reqwest::Url::parse(value).ok()?;
    let ticket = url.path().strip_prefix("/api/video/youtube/hls/")?;
    (matches!(
        url.host_str(),
        Some("127.0.0.1") | Some("localhost") | Some("::1")
    ) && ticket.len() == 64
        && ticket.bytes().all(|byte| byte.is_ascii_hexdigit()))
    .then(|| ticket.to_string())
}

/// 建一条视频下载任务。
pub fn enqueue_video(
    state: Arc<AppState>,
    manager: Arc<DownloadManager>,
    mut req: VideoDownloadRequest,
    hold: bool,
) -> DownloadTask {
    let external_preparation = state
        .provider(req.platform)
        .is_some_and(|provider| provider.capabilities().external_download_preparation);
    // 只要音轨时画质选项无意义，标成 audio；否则是 "1080p" 这样的高度
    let quality = if req.audio_only {
        "audio".to_string()
    } else {
        format!("{}p", req.max_height)
    };
    let (dest_dir, folder) = resolve_output_dir(
        &req.dest_dir,
        &req.folder,
        &state.config.download_dir().to_string_lossy(),
    );
    req.folder = folder;
    let title = {
        let hint = req.title.trim();
        if hint.is_empty() {
            video_placeholder_title(&req)
        } else {
            hint.to_string()
        }
    };
    let platform = req.platform;
    let mut task = new_task(
        TaskKind::Video,
        platform,
        req.bvid.trim().to_string(),
        &title,
        req.artist.trim(),
        quality,
        req.dest_dir.clone(),
        dest_dir.clone(),
        req.cover.trim().to_string(),
    );
    task.video_only = req.video_only;
    if platform == Platform::Bilibili {
        task.video_page = Some(DownloadVideoPage {
            index: req.page_index,
            count: req.page_count,
            title: req.page_title.trim().to_string(),
        });
    }
    let cancel = CancellationToken::new();
    manager.insert_with_retry(
        task.clone(),
        cancel.clone(),
        None,
        Some(VideoRetry {
            request: req.clone(),
            output_dir: dest_dir.clone(),
            external_preparation,
        }),
    );
    let queued_generation = manager.start_generation();

    let id = task.id.clone();
    manager.register_admission(&task.id, 1, queued_generation, !hold, false);
    tokio::spawn(run_video(
        state,
        manager,
        id,
        cancel,
        1,
        queued_generation,
        !hold,
        false,
    ));
    task
}

#[allow(clippy::too_many_arguments)]
async fn run_video(
    state: Arc<AppState>,
    manager: Arc<DownloadManager>,
    id: String,
    cancel: CancellationToken,
    worker_generation: u64,
    queued_generation: u64,
    allow_auto_start: bool,
    start_immediately: bool,
) {
    let _admission_wake = AdmissionWake(manager.clone());
    if !start_immediately
        && !wait_until_started(&manager, &cancel, queued_generation, allow_auto_start).await
    {
        return;
    }
    let Some(_permit) = acquire_ordered_download_permit(&manager, &id, worker_generation, &cancel).await else {
        return;
    };
    if cancel.is_cancelled() {
        return;
    }
    let default_dir = state.config.download_dir().to_string_lossy().into_owned();
    let Some(retry) = manager.start_video_for(&id, Some(worker_generation), &default_dir) else {
        return;
    };
    manager.wake_admission();
    let worker = DownloadAttempt {
        manager: Arc::clone(&manager),
        id: id.clone(),
        generation: worker_generation,
    };
    let VideoRetry {
        request: req,
        output_dir: dest_dir,
        external_preparation,
    } = retry;
    let platform = req.platform;
    // A task saved while its provider still needed outside preparation (YouTube's retired Safari
    // HLS) follows what the provider needs now, or a retry would wait for a webview that no
    // longer prepares anything.
    let external_preparation = external_preparation
        && state
            .provider(platform)
            .is_some_and(|provider| provider.capabilities().external_download_preparation);
    let explicit_dest = !req.dest_dir.trim().is_empty();
    create_playlist_folder(&dest_dir, &req.folder);
    if let Err(message) = validate_download_target(Path::new(&dest_dir)) {
        worker.settle(TaskState::Failed, &message);
        return;
    }
    let Some(video_provider) = state.video_provider(platform).cloned() else {
        worker.settle(TaskState::Failed, "视频 Provider 不可用");
        return;
    };

    // 先解析一次拿标题：队列里挂个 BV 号用户根本认不出是哪个视频。
    // 放在这里而不是放在 HTTP 处理函数里：B 站这一跳可能要好几秒（限流时更久），
    // 同步等的话「点下载」按钮要卡住那么久才回应。解析失败不影响下载。
    // 探针优先用 url：用户贴的短链里带 p= 分 P 信息，bvid 没有。
    let probe = if req.url.trim().is_empty() {
        req.bvid.clone()
    } else {
        req.url.clone()
    };
    let resolved = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            worker.settle(TaskState::Canceled, "已取消");
            return;
        }
        resolved = video_provider.resolve_video(&probe) => resolved,
    };
    let mut resolved_source_key = req.bvid.trim().to_string();
    match resolved {
        Ok(info) => {
            if !info.bvid.trim().is_empty() {
                resolved_source_key = info.bvid.trim().to_string();
            }
            worker.apply_video_resolution(&info);
        }
        Err(err) => tracing::debug!(
            task_id = %id,
            platform = platform.as_str(),
            failure_kind = safe_failure_kind(&format!("{err:#}")),
            "视频信息预解析失败（不影响下载）"
        ),
    }
    if external_preparation {
        worker.phase(TaskPhase::Authorizing);
        if !wait_for_prepared_source(&worker, &cancel).await {
            if cancel.is_cancelled() || !worker.current() {
                worker.settle(TaskState::Canceled, "已取消");
            } else {
                worker.settle(TaskState::Failed, "下载来源未及时就绪，请重试");
            }
            return;
        }
    }
    let progress_worker = worker.clone();
    let progress: kdj_providers::ProgressSink = Arc::new(move |downloaded: u64, total: u64| {
        progress_worker.progress(downloaded, total);
    });

    let prepared_source_url = worker.take_prepared_source_url();
    let prepared_hls_ticket = prepared_source_url
        .as_deref()
        .and_then(local_youtube_hls_ticket);
    let downloaded = tokio::select! {
        biased;
        _ = cancel.cancelled() => {
            if let Some(ticket) = prepared_hls_ticket.as_deref() {
                state.cancel_youtube_hls_resource(ticket);
            }
            worker.settle(TaskState::Canceled, "已取消");
            return;
        }
        downloaded = video_provider.download_video_prepared(
            &req,
            &cancel,
            &progress,
            prepared_source_url.as_deref(),
        ) => downloaded,
    };
    if let Some(ticket) = prepared_hls_ticket.as_deref() {
        state.cancel_youtube_hls_resource(ticket);
    }
    match downloaded {
        // 和音频一路同理：取消撞上"最后一块刚好下完"不能算成功
        Ok(_) if cancel.is_cancelled() || !worker.current() => {
            worker.settle(TaskState::Canceled, "已取消");
        }
        Ok(path) => {
            worker.phase(TaskPhase::Relocating);
            let path = match worker.commit(|| relocate_download(&path, &dest_dir)) {
                None => return,
                Some(Ok(path)) => path,
                Some(Err(message)) => {
                    worker.settle(
                        TaskState::Failed,
                        &format!("已下载但移入目标文件夹失败：{message}"),
                    );
                    return;
                }
            };
            if cancel.is_cancelled() || !worker.current() {
                worker.settle(TaskState::Canceled, "已取消");
                return;
            }
            // 只要音轨：进曲库。完整视频默认不进（免得搅乱曲库），
            // 但拖进某个文件夹时用户就是要它出现在那里——dest_dir 非空也入库。
            let should_import = req.audio_only || explicit_dest;
            let track_id = if should_import {
                worker.phase(TaskPhase::Importing);
                match worker.commit(|| {
                    state
                        .library
                        .upsert_file(&path, platform.as_str(), &resolved_source_key)
                }) {
                    None => return,
                    Some(Ok(id)) => Some(id),
                    Some(Err(err)) => {
                        let message = format!("视频已下载，但加入曲库失败：{err:#}");
                        worker.fail_after_download(&path, &message);
                        return;
                    }
                }
            } else {
                None
            };
            if !worker.finish(&path, track_id) {
                return;
            }
            if let Some(track_id) = track_id {
                state.hub.publish_library_updated(&[track_id]);
            }
        }
        Err(err) if cancel.is_cancelled() => {
            tracing::debug!(
                task_id = %id,
                failure_kind = safe_failure_kind(&format!("{err:#}")),
                "视频下载已取消"
            );
            worker.settle(TaskState::Canceled, "已取消");
        }
        Err(err) => {
            let message = format!("{err:#}");
            // 同上：settle 已把原因带给队列面板，不再另发浮层事件
            worker.settle(TaskState::Failed, &message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manager() -> DownloadManager {
        DownloadManager::new(EventHub::default(), 3, true)
    }

    #[test]
    fn worker_generation_blocks_every_old_mutation_after_audio_retry() {
        let manager = Arc::new(manager());
        manager.insert_with_retry(
            sample_task("generation", TaskState::Queued, 1.0),
            CancellationToken::new(),
            Some(sample_audio_retry(false)),
            None,
        );
        let old = DownloadAttempt {
            manager: manager.clone(),
            id: "generation".into(),
            generation: 1,
        };
        manager
            .start_audio_for(&old.id, Some(old.generation), "")
            .unwrap();
        old.progress(50, 100);
        manager.pause_all();
        let (_, _, _, generation) = manager.prepare_audio_retry(&old.id).unwrap();
        assert_ne!(generation, old.generation);
        // A stale queued future must not steal the retry's Queued -> Running transition.
        assert!(manager
            .start_audio_for(&old.id, Some(old.generation), "")
            .is_none());
        manager.start_audio_for(&old.id, Some(generation), "").unwrap();
        let fresh = DownloadAttempt {
            manager: manager.clone(),
            id: old.id.clone(),
            generation,
        };
        fresh.progress(10, 200);
        let before = serde_json::to_value(manager.get(&old.id)).unwrap();
        let mut events = manager.hub.subscribe();

        old.phase(TaskPhase::Importing);
        old.progress(100, 100);
        old.settle(TaskState::Canceled, "old cancellation");
        old.settle(TaskState::Failed, "old failure");
        old.fail_after_download(Path::new("/nonexistent/old.mp3"), "old import");
        assert!(!old.finish(Path::new("/nonexistent/old.mp3"), Some(99)));
        assert!(old
            .commit(|| panic!("stale worker must not publish files or import tracks"))
            .is_none());
        let committed = std::cell::Cell::new(false);
        assert_eq!(fresh.commit(|| committed.set(true)), Some(()));
        assert!(committed.get());

        assert_eq!(serde_json::to_value(manager.get(&old.id)).unwrap(), before);
        assert!(
            events.try_recv().is_err(),
            "old generation must publish no stale UI events"
        );
        assert!(fresh.finish(Path::new("/nonexistent/new.flac"), Some(7)));
        assert_eq!(manager.get(&old.id).unwrap().track_id, Some(7));
    }

    #[test]
    fn worker_generation_cannot_take_a_retrys_one_shot_source() {
        let manager = Arc::new(manager());
        manager.insert_with_retry(
            sample_task("prepared-generation", TaskState::Queued, 1.0),
            CancellationToken::new(),
            Some(sample_audio_retry(true)),
            None,
        );
        let old = DownloadAttempt {
            manager: manager.clone(),
            id: "prepared-generation".into(),
            generation: 1,
        };
        manager.start_audio_for(&old.id, Some(1), "").unwrap();
        let old_preparation = manager
            .entries
            .lock()
            .unwrap()
            .get(&old.id)
            .unwrap()
            .preparation_attempt;
        manager.pause_all();
        let (_, _, _, generation) = manager.prepare_audio_retry(&old.id).unwrap();
        manager.start_audio_for(&old.id, Some(generation), "").unwrap();
        let fresh = DownloadAttempt {
            manager: manager.clone(),
            id: old.id.clone(),
            generation,
        };
        let preparation = manager
            .entries
            .lock()
            .unwrap()
            .get(&old.id)
            .unwrap()
            .preparation_attempt;
        assert!(preparation > old_preparation);
        manager
            .attach_prepared_source(&old.id, preparation, "fresh-source".into())
            .unwrap();

        assert!(old.peek_prepared_source_url().is_none());
        assert!(old.take_prepared_source_url().is_none());
        assert_eq!(
            fresh.take_prepared_source_url().as_deref(),
            Some("fresh-source")
        );
        assert!(fresh.take_prepared_source_url().is_none());
    }

    #[test]
    fn worker_generation_blocks_stale_video_resolution_and_publication() {
        let manager = Arc::new(manager());
        let mut task = sample_task("video-generation", TaskState::Queued, 1.0);
        task.kind = TaskKind::Video;
        task.platform = Platform::Youtube;
        manager.insert_with_retry(
            task,
            CancellationToken::new(),
            None,
            Some(VideoRetry {
                request: VideoDownloadRequest {
                    platform: Platform::Youtube,
                    ..Default::default()
                },
                output_dir: "/video".into(),
                external_preparation: true,
            }),
        );
        let old = DownloadAttempt {
            manager: manager.clone(),
            id: "video-generation".into(),
            generation: 1,
        };
        manager.start_video_for(&old.id, Some(1), "").unwrap();
        manager.pause_all();
        let (_, _, _, generation) = manager.prepare_video_retry(&old.id).unwrap();
        assert!(manager.start_video_for(&old.id, Some(1), "").is_none());
        manager.start_video_for(&old.id, Some(generation), "").unwrap();
        let before = serde_json::to_value(manager.get(&old.id)).unwrap();
        old.apply_video_resolution(&VideoInfo {
            platform: Platform::Youtube,
            bvid: "old-source".into(),
            title: "old title".into(),
            author: "old author".into(),
            cover: "old cover".into(),
            duration: 180,
            pages: Vec::new(),
            options: Vec::new(),
            logged_in: true,
        });
        assert_eq!(serde_json::to_value(manager.get(&old.id)).unwrap(), before);
        let fresh = DownloadAttempt {
            manager: manager.clone(),
            id: old.id.clone(),
            generation,
        };
        fresh
            .commit(|| {
                // Pause/retry must not acknowledge a new generation while local publication runs.
                assert!(manager.entries.try_lock().is_err());
            })
            .unwrap();
        manager.pause_all();
        assert!(fresh
            .commit(|| panic!("paused worker must not publish"))
            .is_none());
    }

    fn sample_task(id: &str, state: TaskState, created_at: f64) -> DownloadTask {
        DownloadTask {
            id: id.into(),
            kind: TaskKind::Audio,
            platform: Platform::Wyy,
            source_key: String::new(),
            title: "t".into(),
            artist: String::new(),
            quality: "flac".into(),
            state,
            phase: if state == TaskState::Done {
                TaskPhase::Completed
            } else {
                TaskPhase::Waiting
            },
            progress: 0.0,
            downloaded_bytes: 0,
            total_bytes: 0,
            speed_bps: 0.0,
            path: String::new(),
            error: String::new(),
            previous_error: String::new(),
            track_id: None,
            dest_dir: String::new(),
            output_dir: String::new(),
            cover: String::new(),
            video_page: None,
            video_only: false,
            created_at,
            updated_at: created_at,
        }
    }

    fn sample_audio_retry(external_preparation: bool) -> AudioRetry {
        AudioRetry {
            source: SongSource {
                platform: Platform::Ytm,
                key: "source-key".into(),
                title: "song".into(),
                artists: vec!["artist".into()],
                album: String::new(),
                duration: None,
                cover: String::new(),
                max_quality: Some(Quality::Flac),
                vip: false,
                payload: Default::default(),
            },
            quality: Quality::Flac,
            analyze: true,
            dest_dir: "/tmp/music".into(),
            follow_default_dir: false,
            folder: String::new(),
            external_preparation,
        }
    }

    fn journal_path(name: &str) -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "kdj-download-journal-{name}-{}-{:016x}",
            std::process::id(),
            rand::random::<u64>()
        ));
        (root.join("download-queue.json"), root)
    }

    #[test]
    fn terminal_activity_is_detailed_without_copying_private_task_fields() {
        let (_journal, root) = journal_path("terminal-activity");
        let activity_log = ActivityLog::new(root.clone()).unwrap();
        let manager = DownloadManager::new(EventHub::default(), 1, true)
            .with_activity_log(activity_log.clone());
        let mut task = sample_task("safe-task-id", TaskState::Running, now_secs() - 1.0);
        task.title = "private title".into();
        task.source_key = "private-source-key".into();
        task.dest_dir = "/Users/example/private".into();
        task.phase = TaskPhase::Importing;
        manager.insert(task, CancellationToken::new());

        manager.settle(
            "safe-task-id",
            TaskState::Failed,
            "403 https://media.invalid/file?access_token=private-token",
        );
        let entry = activity_log
            .overview(Some(ActivityCategory::Network), 1)
            .entries
            .pop()
            .unwrap();
        assert_eq!(entry.action, "音频下载失败");
        assert_eq!(entry.target, "wyy");
        assert!(entry.detail.contains("阶段：importing"));
        assert!(entry.detail.contains("失败类别：authentication"));
        let serialized = serde_json::to_string(&entry).unwrap();
        for private in [
            "private title",
            "private-source-key",
            "/Users/example/private",
            "media.invalid",
            "private-token",
        ] {
            assert!(!serialized.contains(private), "泄露了：{private}");
        }

        activity_log.clear().unwrap();
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn unfinished_downloads_restore_paused_with_retry_parameters() {
        let (path, root) = journal_path("resume");
        {
            let manager =
                DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
            let mut task = sample_task("resume", TaskState::Queued, 1.0);
            task.kind = TaskKind::Audio;
            task.platform = Platform::Ytm;
            manager.insert_with_retry(
                task,
                CancellationToken::new(),
                Some(sample_audio_retry(true)),
                None,
            );
            manager.start_audio("resume").unwrap();
            manager.progress("resume", 62, 100);
            manager
                .attach_prepared_source("resume", 1, "https://temporary.invalid/media".into())
                .unwrap();
        }

        let reopened = DownloadManager::open(EventHub::default(), 2, false, path).unwrap();
        let task = reopened.get("resume").unwrap();
        assert_eq!(task.state, TaskState::Paused);
        assert_eq!(task.phase, TaskPhase::Waiting);
        assert_eq!(reopened.restartable_ids(), vec!["resume"]);
        assert!(reopened.pending_download_preparations().is_empty());
        reopened.prepare_audio_retry("resume").unwrap();
        reopened.start_audio("resume").unwrap();
        assert_eq!(
            reopened.pending_download_preparations()[0].id(),
            "resume",
            "短期媒体 URL 不能跨重启复用，必须重新准备"
        );
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn terminal_history_and_removal_survive_reopen() {
        let (path, root) = journal_path("terminal");
        {
            let manager =
                DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
            manager.insert(
                sample_task("done", TaskState::Done, 1.0),
                CancellationToken::new(),
            );
        }
        {
            let manager =
                DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
            assert_eq!(manager.get("done").unwrap().state, TaskState::Done);
            assert!(manager.remove_finished("done").is_some());
        }
        let reopened = DownloadManager::open(EventHub::default(), 2, false, path).unwrap();
        assert!(reopened.get("done").is_none());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn legacy_video_history_recovers_the_bilibili_share_key() {
        let mut task = sample_task("bili-share", TaskState::Done, 1.0);
        task.kind = TaskKind::Video;
        task.platform = Platform::Bilibili;
        let persisted = PersistedEntry {
            task,
            audio_retry: None,
            video_retry: Some(VideoRetry {
                request: VideoDownloadRequest {
                    platform: Platform::Bilibili,
                    bvid: "BV1eiXRYHEzL".into(),
                    page_index: 2,
                    ..Default::default()
                },
                output_dir: "/video".into(),
                external_preparation: false,
            }),
        };

        let (_, restored) = persisted.restore().expect("队列记录应可恢复");
        assert_eq!(restored.task.source_key, "BV1eiXRYHEzL");
        assert_eq!(
            restored.task.video_page.as_ref().map(|page| page.index),
            Some(2)
        );
    }

    #[test]
    fn bilibili_resolution_writes_the_real_page_label_into_the_task() {
        let manager = manager();
        let mut task = sample_task("bili-p3", TaskState::Queued, 1.0);
        task.kind = TaskKind::Video;
        task.platform = Platform::Bilibili;
        manager.insert(task, CancellationToken::new());
        manager.attach_video_retry(
            "bili-p3",
            VideoRetry {
                request: VideoDownloadRequest {
                    platform: Platform::Bilibili,
                    bvid: "BV1L94y1H7CV".into(),
                    page_index: 2,
                    ..Default::default()
                },
                output_dir: "/video".into(),
                external_preparation: false,
            },
        );

        manager.apply_video_resolution(
            "bili-p3",
            &VideoInfo {
                platform: Platform::Bilibili,
                bvid: "BV1L94y1H7CV".into(),
                title: "合集".into(),
                author: "UP主".into(),
                cover: String::new(),
                duration: 360,
                pages: vec![
                    kdj_core::models::VideoPage {
                        index: 0,
                        title: "第一段".into(),
                        duration: 120,
                    },
                    kdj_core::models::VideoPage {
                        index: 1,
                        title: "第二段".into(),
                        duration: 120,
                    },
                    kdj_core::models::VideoPage {
                        index: 2,
                        title: "第三段".into(),
                        duration: 120,
                    },
                ],
                options: Vec::new(),
                logged_in: false,
            },
        );

        let task = manager.get("bili-p3").expect("任务仍在队列中");
        let page = task.video_page.expect("B 站任务应公开分 P");
        assert_eq!(page.index, 2);
        assert_eq!(page.count, 3);
        assert_eq!(page.title, "第三段");
    }

    #[test]
    fn corrupt_download_journal_is_quarantined_instead_of_blocking_startup() {
        let (path, root) = journal_path("corrupt");
        fs::create_dir_all(&root).unwrap();
        fs::write(&path, b"{ definitely not json").unwrap();

        let manager = DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
        assert!(manager.list().is_empty());
        assert!(path.is_file(), "启动后要建立新的空 journal");
        assert!(fs::read_dir(&root)
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().contains(".corrupt-")));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn oversized_download_journal_is_quarantined_before_it_is_read() {
        let (path, root) = journal_path("oversized");
        fs::create_dir_all(&root).unwrap();
        let file = fs::File::create(&path).unwrap();
        file.set_len(DOWNLOAD_JOURNAL_MAX_BYTES + 1).unwrap();
        drop(file);

        let manager = DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();

        assert!(manager.list().is_empty());
        assert!(path.is_file());
        assert!(fs::read_dir(&root)
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().contains(".corrupt-")));
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn failed_audio_can_be_reset_with_its_original_retry_parameters() {
        let manager = manager();
        let cancel = CancellationToken::new();
        let mut task = sample_task("retry", TaskState::Failed, 1.0);
        task.progress = 0.8;
        task.downloaded_bytes = 800;
        task.total_bytes = 1000;
        task.error = "网络失败".into();
        manager.insert(task, cancel);
        manager.attach_audio_retry(
            "retry",
            AudioRetry {
                source: SongSource {
                    platform: Platform::Wyy,
                    key: "123".into(),
                    title: "song".into(),
                    artists: vec!["artist".into()],
                    album: String::new(),
                    duration: None,
                    cover: String::new(),
                    max_quality: None,
                    vip: false,
                    payload: Default::default(),
                },
                quality: Quality::Flac,
                analyze: true,
                dest_dir: "/music".into(),
                follow_default_dir: false,
                folder: String::new(),
                external_preparation: false,
            },
        );

        assert_eq!(manager.restartable_ids(), vec!["retry"]);
        let (task, retry, fresh_cancel, _generation) =
            manager.prepare_audio_retry("retry").unwrap();
        assert_eq!(task.state, TaskState::Queued);
        assert_eq!(task.progress, 0.0);
        assert_eq!(task.downloaded_bytes, 0);
        assert_eq!(task.total_bytes, 0);
        assert!(task.error.is_empty());
        assert_eq!(task.previous_error, "网络失败");
        assert_eq!(retry.source.key, "123");
        assert_eq!(retry.dest_dir, "/music");
        assert!(!fresh_cancel.is_cancelled());
        assert!(manager.restartable_ids().is_empty());
        // 排队中的任务也能被点名开始，但同一时刻只能有一个 worker 持有它
        assert!(manager.prepare_audio_retry("retry").is_ok());
        assert!(fresh_cancel.is_cancelled());
    }

    #[test]
    fn previous_error_survives_a_paused_retry_and_the_journal() {
        let (path, root) = journal_path("previous-error");
        {
            let manager =
                DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
            let mut task = sample_task("again", TaskState::Failed, 1.0);
            task.error = "第一次失败".into();
            manager.insert_with_retry(
                task,
                CancellationToken::new(),
                Some(sample_audio_retry(false)),
                None,
            );
            manager.prepare_audio_retry("again").unwrap();
            manager.pause_all();
            // 暂停后重开没有新错误，不能把上次失败原因冲掉。
            let task = manager.prepare_audio_retry("again").unwrap().0;
            assert!(task.error.is_empty());
            assert_eq!(task.previous_error, "第一次失败");
        }
        let reopened = DownloadManager::open(EventHub::default(), 2, false, path).unwrap();
        assert_eq!(reopened.get("again").unwrap().previous_error, "第一次失败");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn missing_files_lists_finished_tasks_whose_file_is_gone() {
        let (_journal, root) = journal_path("missing-files");
        fs::create_dir_all(&root).unwrap();
        let present = root.join("present.flac");
        fs::write(&present, b"x").unwrap();
        let gone = root.join("gone.flac").to_string_lossy().into_owned();
        let manager = manager();
        for (id, state, path) in [
            ("present", TaskState::Done, present.to_string_lossy().into_owned()),
            ("gone", TaskState::Done, gone.clone()),
            ("no-path", TaskState::Done, String::new()),
            ("failed", TaskState::Failed, gone.clone()),
            ("queued", TaskState::Queued, gone.clone()),
        ] {
            let mut task = sample_task(id, state, 1.0);
            task.path = path;
            manager.insert(task, CancellationToken::new());
        }
        assert_eq!(manager.missing_files(), vec!["failed", "gone"]);
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn queued_audio_quality_updates_the_task_and_worker_parameters_together() {
        let manager = manager();
        manager.insert(
            sample_task("quality", TaskState::Queued, 1.0),
            CancellationToken::new(),
        );
        manager.attach_audio_retry(
            "quality",
            AudioRetry {
                source: SongSource {
                    platform: Platform::Wyy,
                    key: "123".into(),
                    title: "song".into(),
                    artists: vec!["artist".into()],
                    album: String::new(),
                    duration: None,
                    cover: String::new(),
                    max_quality: None,
                    vip: false,
                    payload: Default::default(),
                },
                quality: Quality::Flac,
                analyze: true,
                dest_dir: "/music".into(),
                follow_default_dir: false,
                folder: String::new(),
                external_preparation: false,
            },
        );

        let task = manager
            .set_queued_audio_quality("quality", Quality::Q128)
            .unwrap();
        assert_eq!(task.quality, "128");
        let retry = manager.start_audio("quality").unwrap();
        assert_eq!(retry.quality, Quality::Q128);
        assert!(manager
            .set_queued_audio_quality("quality", Quality::Q320)
            .is_err());
    }

    #[test]
    fn default_folder_tasks_follow_a_changed_download_folder_until_they_start() {
        let manager = manager();
        // 未指定目标：成品目录入队时是 /tmp/music，但它只是当时的默认下载文件夹。
        let mut follows = sample_task("follows", TaskState::Queued, 1.0);
        follows.output_dir = "/tmp/music".into();
        manager.insert(follows, CancellationToken::new());
        manager.attach_audio_retry("follows", sample_audio_retry(false));
        // 显式拖进某个文件夹：改默认下载文件夹不能把它带走。
        let mut pinned = sample_task("pinned", TaskState::Queued, 2.0);
        pinned.dest_dir = "/tmp/music".into();
        pinned.output_dir = "/tmp/music".into();
        manager.insert(pinned, CancellationToken::new());
        manager.attach_audio_retry("pinned", sample_audio_retry(false));
        // 拖进「全部曲目」：带着展开后的路径，但仍然跟随默认下载文件夹。
        let mut video = sample_task("video", TaskState::Paused, 3.0);
        video.kind = TaskKind::Video;
        video.dest_dir = "/tmp/music".into();
        video.output_dir = "/tmp/music".into();
        manager.insert(video, CancellationToken::new());
        manager.attach_video_retry(
            "video",
            VideoRetry {
                request: VideoDownloadRequest {
                    bvid: "BV1example".into(),
                    dest_dir: "/tmp/music".into(),
                    follow_default_dir: true,
                    ..Default::default()
                },
                output_dir: "/tmp/music".into(),
                external_preparation: false,
            },
        );

        manager.follow_default_dir("/tmp/new");
        assert_eq!(manager.get("follows").unwrap().output_dir, "/tmp/new");
        assert_eq!(manager.get("follows").unwrap().dest_dir, "");
        assert_eq!(manager.get("pinned").unwrap().output_dir, "/tmp/music");
        let video = manager.get("video").unwrap();
        assert_eq!((video.dest_dir.as_str(), video.output_dir.as_str()), ("/tmp/new", "/tmp/new"));

        // 设置在别处改过（没经过 follow_default_dir）时，开跑那一刻仍以当前默认目录为准。
        let retry = manager.start_audio_for("follows", None, "/tmp/newer").unwrap();
        assert_eq!(retry.dest_dir, "/tmp/newer");
        assert_eq!(manager.get("follows").unwrap().output_dir, "/tmp/newer");
        let retry = manager.start_audio_for("pinned", None, "/tmp/newer").unwrap();
        assert_eq!(retry.dest_dir, "/tmp/music");
        // 已经开跑的任务不再跟着后续的设置变化跑。
        manager.follow_default_dir("/tmp/late");
        assert_eq!(manager.get("follows").unwrap().output_dir, "/tmp/newer");
    }

    #[test]
    fn playlist_tasks_keep_their_folder_under_a_changed_download_folder() {
        let manager = manager();
        let mut audio = sample_task("audio", TaskState::Queued, 1.0);
        audio.output_dir = "/tmp/music/土嗨".into();
        manager.insert(audio, CancellationToken::new());
        let mut retry = sample_audio_retry(false);
        retry.dest_dir = "/tmp/music/土嗨".into();
        retry.folder = "土嗨".into();
        manager.attach_audio_retry("audio", retry);
        let mut video = sample_task("video", TaskState::Queued, 2.0);
        video.kind = TaskKind::Video;
        video.output_dir = "/tmp/music/土嗨".into();
        manager.insert(video, CancellationToken::new());
        manager.attach_video_retry(
            "video",
            VideoRetry {
                request: VideoDownloadRequest {
                    bvid: "BV1example".into(),
                    folder: "土嗨".into(),
                    ..Default::default()
                },
                output_dir: "/tmp/music/土嗨".into(),
                external_preparation: false,
            },
        );

        manager.follow_default_dir("/tmp/new");
        let expected = Path::new("/tmp/new").join("土嗨").to_string_lossy().into_owned();
        assert_eq!(manager.get("audio").unwrap().output_dir, expected);
        let video = manager.get("video").unwrap();
        assert_eq!((video.dest_dir.as_str(), video.output_dir.as_str()), ("", expected.as_str()));
        assert_eq!(manager.start_audio_for("audio", None, "/tmp/new").unwrap().dest_dir, expected);
    }

    #[test]
    fn failed_video_can_be_reset_with_its_original_request() {
        let manager = manager();
        let mut task = sample_task("video-retry", TaskState::Failed, 1.0);
        task.kind = TaskKind::Video;
        task.platform = Platform::Bilibili;
        task.error = "网络失败".into();
        manager.insert(task, CancellationToken::new());
        manager.attach_video_retry(
            "video-retry",
            VideoRetry {
                request: VideoDownloadRequest {
                    platform: Platform::Bilibili,
                    bvid: "BV1example".into(),
                    max_height: 1440,
                    ..Default::default()
                },
                output_dir: "/video".into(),
                external_preparation: false,
            },
        );

        assert_eq!(manager.restartable_ids(), vec!["video-retry"]);
        let updated = manager
            .set_pending_video_height("video-retry", 720)
            .unwrap();
        assert_eq!(updated.quality, "720p");
        let (task, retry, cancel, _generation) =
            manager.prepare_video_retry("video-retry").unwrap();
        assert_eq!(task.state, TaskState::Queued);
        assert!(task.error.is_empty());
        assert_eq!(retry.request.max_height, 720);
        assert_eq!(retry.output_dir, "/video");
        assert!(!cancel.is_cancelled());
        let retry = manager.start_video("video-retry").unwrap();
        assert_eq!(retry.request.max_height, 720);
        assert_eq!(
            manager.get("video-retry").unwrap().phase,
            TaskPhase::Resolving
        );
    }

    #[test]
    fn url_only_youtube_video_is_resolved_before_external_preparation() {
        let manager = manager();
        let mut task = sample_task("youtube-url", TaskState::Queued, 1.0);
        task.kind = TaskKind::Video;
        task.platform = Platform::Youtube;
        task.title = "https://youtu.be/dQw4w9WgXcQ".into();
        manager.insert(task, CancellationToken::new());
        manager.attach_video_retry(
            "youtube-url",
            VideoRetry {
                request: VideoDownloadRequest {
                    platform: Platform::Youtube,
                    url: "https://youtu.be/dQw4w9WgXcQ".into(),
                    max_height: 1080,
                    ..Default::default()
                },
                output_dir: "/video".into(),
                external_preparation: true,
            },
        );

        manager.start_video("youtube-url").unwrap();
        assert!(manager.pending_download_preparations().is_empty());
        manager.apply_video_resolution(
            "youtube-url",
            &VideoInfo {
                platform: Platform::Youtube,
                bvid: "dQw4w9WgXcQ".into(),
                title: "resolved title".into(),
                author: "resolved author".into(),
                cover: "https://i.ytimg.com/cover.jpg".into(),
                duration: 180,
                pages: Vec::new(),
                options: Vec::new(),
                logged_in: true,
            },
        );
        manager.phase("youtube-url", TaskPhase::Authorizing);

        let pending = manager.pending_download_preparations();
        let PendingDownloadPreparation::Video { request, .. } = &pending[0] else {
            panic!("YouTube 视频应返回视频准备请求");
        };
        assert_eq!(request.bvid, "dQw4w9WgXcQ");
        let task = manager.get("youtube-url").unwrap();
        assert_eq!(task.source_key, request.bvid);
        assert_eq!(task.title, "resolved title");
    }

    #[test]
    fn task_phase_exposes_one_platform_neutral_lifecycle() {
        let manager = manager();
        manager.insert(
            sample_task("phase", TaskState::Queued, 1.0),
            CancellationToken::new(),
        );
        manager.start("phase", TaskPhase::Resolving);
        let resolving = manager.get("phase").unwrap();
        assert_eq!(resolving.state, TaskState::Running);
        assert_eq!(resolving.phase, TaskPhase::Resolving);

        manager.progress("phase", 128, 1_024);
        assert_eq!(manager.get("phase").unwrap().phase, TaskPhase::Downloading);

        manager.progress("phase", 1_024, 1_024);
        let processing = manager.get("phase").unwrap();
        assert_eq!(processing.state, TaskState::Processing);
        assert_eq!(processing.phase, TaskPhase::PostProcessing);

        manager.settle("phase", TaskState::Done, "");
        assert_eq!(manager.get("phase").unwrap().phase, TaskPhase::Completed);
    }

    #[test]
    fn entering_download_bypasses_byte_progress_throttling() {
        let hub = EventHub::default();
        let mut events = hub.subscribe();
        let manager = DownloadManager::new(hub, 1, true);
        manager.insert(
            sample_task("phase-event", TaskState::Queued, 1.0),
            CancellationToken::new(),
        );
        manager.start("phase-event", TaskPhase::Resolving);
        while events.try_recv().is_ok() {}

        // 0 / 0 是 HLS 等未知总量下载的真实起点；即使字节尚未前进也要立即通知 UI。
        manager.progress("phase-event", 0, 0);
        let event = events.try_recv().expect("下载阶段切换应立即广播");
        assert!(event.contains(r#""phase":"downloading""#), "{event}");
    }

    #[test]
    fn externally_prepared_sources_cover_task_lifecycle_and_are_consumed_once() {
        let manager = manager();
        for (id, created_at) in [("later", 2.0), ("first", 1.0)] {
            let mut task = sample_task(id, TaskState::Queued, created_at);
            task.platform = Platform::Ytm;
            manager.insert(task, CancellationToken::new());
            manager.attach_audio_retry(
                id,
                AudioRetry {
                    source: SongSource {
                        platform: Platform::Ytm,
                        key: format!("key-{id}"),
                        title: id.into(),
                        artists: vec!["artist".into()],
                        album: String::new(),
                        duration: None,
                        cover: String::new(),
                        max_quality: None,
                        vip: false,
                        payload: Default::default(),
                    },
                    quality: Quality::Q320,
                    analyze: false,
                    dest_dir: String::new(),
                    follow_default_dir: false,
                    folder: String::new(),
                    external_preparation: true,
                },
            );
            manager.start_audio(id).unwrap();
        }

        let pending = manager.pending_download_preparations();
        assert_eq!(
            pending
                .iter()
                .map(PendingDownloadPreparation::id)
                .collect::<Vec<_>>(),
            vec!["first", "later"]
        );
        let failed = manager
            .fail_preparation("later", 1, "浏览器挑战失败")
            .unwrap();
        assert_eq!(failed.state, TaskState::Failed);
        assert_eq!(failed.phase, TaskPhase::Authorizing);
        assert_eq!(failed.error, "浏览器挑战失败");
        manager
            .attach_prepared_source("first", 1, "https://googlevideo.test/audio".into())
            .unwrap();
        assert_eq!(
            manager.take_prepared_source_url("first").as_deref(),
            Some("https://googlevideo.test/audio")
        );
        assert!(manager.take_prepared_source_url("first").is_none());

        let mut running = sample_task("running", TaskState::Queued, 3.0);
        running.platform = Platform::Ytm;
        manager.insert(running, CancellationToken::new());
        manager.attach_audio_retry(
            "running",
            AudioRetry {
                source: SongSource {
                    platform: Platform::Ytm,
                    key: "key-running".into(),
                    title: "running".into(),
                    artists: vec![],
                    album: String::new(),
                    duration: None,
                    cover: String::new(),
                    max_quality: None,
                    vip: false,
                    payload: Default::default(),
                },
                quality: Quality::Q128,
                analyze: false,
                dest_dir: String::new(),
                follow_default_dir: false,
                folder: String::new(),
                external_preparation: true,
            },
        );
        manager.start_audio("running").unwrap();
        manager
            .attach_prepared_source("running", 1, "https://googlevideo.test/audio".into())
            .unwrap();
        assert!(manager
            .attach_prepared_source("running", 1, "https://googlevideo.test/other".into())
            .is_err());
    }

    #[test]
    fn stale_preparation_cannot_overwrite_a_retried_task() {
        let manager = manager();
        let mut task = sample_task("attempt", TaskState::Queued, 1.0);
        task.platform = Platform::Ytm;
        manager.insert(task, CancellationToken::new());
        manager.attach_audio_retry("attempt", sample_audio_retry(true));
        manager.start_audio("attempt").unwrap();
        assert_eq!(manager.pause_all(), 1);
        manager.prepare_audio_retry("attempt").unwrap();
        manager.start_audio("attempt").unwrap();

        assert!(!manager.preparation_is_current("attempt", 1));
        assert!(manager.preparation_is_current("attempt", 2));
        assert!(manager
            .attach_prepared_source("attempt", 1, "https://stale.invalid/audio".into())
            .is_err());
        let still_running = manager
            .fail_preparation("attempt", 1, "旧请求迟到")
            .unwrap();
        assert_eq!(still_running.state, TaskState::Running);
        assert!(still_running.error.is_empty());
        manager
            .attach_prepared_source("attempt", 2, "https://current.invalid/audio".into())
            .unwrap();
    }

    #[test]
    fn tasks_are_listed_in_creation_order() {
        let manager = manager();
        manager.insert(
            sample_task("b", TaskState::Queued, 200.0),
            CancellationToken::new(),
        );
        manager.insert(
            sample_task("a", TaskState::Queued, 100.0),
            CancellationToken::new(),
        );
        let ids: Vec<String> = manager.list().into_iter().map(|task| task.id).collect();
        assert_eq!(ids, vec!["a", "b"], "队列面板按入队时间排，不是按 id");
    }

    #[test]
    fn removing_one_finished_task_keeps_other_queue_history() {
        let manager = manager();
        manager.insert(
            sample_task("done", TaskState::Done, 1.0),
            CancellationToken::new(),
        );
        manager.insert(
            sample_task("running", TaskState::Running, 2.0),
            CancellationToken::new(),
        );
        assert!(manager.remove_finished("done").is_some());
        assert!(manager.get("done").is_none());
        assert!(manager.get("running").is_some());
        assert!(manager.remove_finished("running").is_none());
    }

    #[test]
    fn cancelling_a_finished_task_does_not_rewrite_it() {
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Done, 1.0),
            CancellationToken::new(),
        );
        let task = manager.cancel("x").unwrap();
        assert_eq!(task.state, TaskState::Done, "完成的任务不该被点成已取消");
    }

    #[test]
    fn cancelling_a_queued_task_removes_it_without_cancelled_history() {
        let manager = manager();
        let cancel = CancellationToken::new();
        manager.insert(sample_task("x", TaskState::Queued, 1.0), cancel.clone());
        let returned = manager.cancel("x").unwrap();
        assert_eq!(returned.state, TaskState::Queued);
        assert!(manager.get("x").is_none(), "尚未开始的任务应直接离开队列");
        assert!(
            cancel.is_cancelled(),
            "等待下载闸门的 worker 也必须被唤醒退出"
        );
    }

    #[test]
    fn cancelling_an_already_cancelled_task_is_idempotent() {
        // Python 的 TERMINAL_STATES 里含 canceled，重复点不该刷新时间戳
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Canceled, 1.0),
            CancellationToken::new(),
        );
        let task = manager.cancel("x").unwrap();
        assert_eq!(task.state, TaskState::Canceled);
        assert_eq!(task.updated_at, 1.0, "终态任务不该被再写一遍");
    }

    #[test]
    fn cancelling_a_running_task_marks_it_and_fires_the_token() {
        let manager = manager();
        let cancel = CancellationToken::new();
        manager.insert(sample_task("x", TaskState::Running, 1.0), cancel.clone());
        let task = manager.cancel("x").unwrap();
        assert_eq!(task.state, TaskState::Canceled);
        assert_eq!(task.error, "已取消");
        assert!(cancel.is_cancelled(), "下载循环要靠这个 token 停下来");
    }

    #[test]
    fn late_worker_updates_cannot_resurrect_a_cancelled_task() {
        let manager = manager();
        let cancel = CancellationToken::new();
        manager.insert(sample_task("x", TaskState::Running, 1.0), cancel);
        manager.cancel("x").unwrap();

        // 取消可能正好撞上 worker 的 start/phase，或已经到达的最后一个网络 chunk。
        manager.start("x", TaskPhase::Resolving);
        manager.phase("x", TaskPhase::Importing);
        manager.progress("x", 50, 100);

        let task = manager.get("x").unwrap();
        assert_eq!(task.state, TaskState::Canceled);
        assert_eq!(task.phase, TaskPhase::Waiting);
        assert_eq!(task.downloaded_bytes, 0);
        assert_eq!(task.progress, 0.0);
    }

    #[test]
    fn cancel_all_removes_queued_and_stops_every_active_task() {
        let manager = manager();
        let queued_cancel = CancellationToken::new();
        let running_cancel = CancellationToken::new();
        let processing_cancel = CancellationToken::new();
        manager.insert(
            sample_task("queued", TaskState::Queued, 1.0),
            queued_cancel.clone(),
        );
        manager.insert(
            sample_task("running", TaskState::Running, 2.0),
            running_cancel.clone(),
        );
        manager.insert(
            sample_task("processing", TaskState::Processing, 3.0),
            processing_cancel.clone(),
        );
        manager.insert(
            sample_task("done", TaskState::Done, 4.0),
            CancellationToken::new(),
        );

        assert_eq!(manager.cancel_all(), 3);
        assert!(manager.get("queued").is_none());
        assert_eq!(manager.get("running").unwrap().state, TaskState::Canceled);
        assert_eq!(
            manager.get("processing").unwrap().state,
            TaskState::Canceled
        );
        assert_eq!(manager.get("done").unwrap().state, TaskState::Done);
        assert!(queued_cancel.is_cancelled());
        assert!(running_cancel.is_cancelled());
        assert!(processing_cancel.is_cancelled());
    }

    #[test]
    fn pause_all_keeps_tasks_restartable_and_blocks_late_worker_updates() {
        let manager = manager();
        let queued_cancel = CancellationToken::new();
        let running_cancel = CancellationToken::new();
        manager.insert(
            sample_task("queued", TaskState::Queued, 1.0),
            queued_cancel.clone(),
        );
        manager.insert(
            sample_task("running", TaskState::Running, 2.0),
            running_cancel.clone(),
        );
        manager.attach_audio_retry(
            "running",
            AudioRetry {
                source: SongSource {
                    platform: Platform::Wyy,
                    key: "123".into(),
                    title: "song".into(),
                    artists: vec!["artist".into()],
                    album: String::new(),
                    duration: None,
                    cover: String::new(),
                    max_quality: None,
                    vip: false,
                    payload: Default::default(),
                },
                quality: Quality::Flac,
                analyze: true,
                dest_dir: "/music".into(),
                follow_default_dir: false,
                folder: String::new(),
                external_preparation: false,
            },
        );

        assert_eq!(manager.pause_all(), 2);
        assert!(queued_cancel.is_cancelled());
        assert!(running_cancel.is_cancelled());
        assert_eq!(manager.get("queued").unwrap().state, TaskState::Paused);
        assert_eq!(manager.get("running").unwrap().state, TaskState::Paused);

        // 暂停前的 worker 可能晚到一帧；这些回调都不能把 Paused 改成别的状态。
        manager.phase("running", TaskPhase::Importing);
        manager.progress("running", 100, 100);
        manager.settle("running", TaskState::Canceled, "已取消");
        assert_eq!(manager.get("running").unwrap().state, TaskState::Paused);

        assert_eq!(manager.restartable_ids(), vec!["running"]);
        let (task, retry, fresh_cancel, _generation) =
            manager.prepare_audio_retry("running").unwrap();
        assert_eq!(task.state, TaskState::Queued);
        assert_eq!(retry.source.key, "123");
        assert!(!fresh_cancel.is_cancelled());
    }

    #[test]
    fn clear_removes_every_inactive_task() {
        let manager = manager();
        manager.insert(
            sample_task("done", TaskState::Done, 1.0),
            CancellationToken::new(),
        );
        manager.insert(
            sample_task("failed", TaskState::Failed, 2.0),
            CancellationToken::new(),
        );
        manager.insert(
            sample_task("canceled", TaskState::Canceled, 3.0),
            CancellationToken::new(),
        );
        manager.insert(
            sample_task("running", TaskState::Running, 4.0),
            CancellationToken::new(),
        );
        manager.insert(
            sample_task("queued", TaskState::Queued, 5.0),
            CancellationToken::new(),
        );
        manager.insert(
            sample_task("paused", TaskState::Paused, 6.0),
            CancellationToken::new(),
        );

        assert_eq!(manager.clear_inactive(), 5);
        let ids: Vec<String> = manager.list().into_iter().map(|task| task.id).collect();
        assert_eq!(ids, vec!["running"], "只有正在执行的任务不能被清掉");
    }

    #[test]
    fn clear_history_removes_only_done_and_canceled_records_and_persists() {
        let (path, root) = journal_path("clear-history");
        {
            let manager =
                DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
            let mut failed = sample_task("failed", TaskState::Failed, 2.0);
            failed.error = "网络错误".into();
            failed.previous_error = "上一次失败".into();
            for task in [
                sample_task("done", TaskState::Done, 1.0),
                failed,
                sample_task("canceled", TaskState::Canceled, 3.0),
                sample_task("running", TaskState::Running, 4.0),
                sample_task("queued", TaskState::Queued, 5.0),
                sample_task("paused", TaskState::Paused, 6.0),
                sample_task("processing", TaskState::Processing, 7.0),
            ] {
                manager.insert(task, CancellationToken::new());
            }

            assert_eq!(manager.clear_history().unwrap(), 2);
            assert_eq!(manager.clear_history().unwrap(), 0);
            let mut ids: Vec<String> = manager.list().into_iter().map(|task| task.id).collect();
            ids.sort();
            assert_eq!(ids, vec!["failed", "paused", "processing", "queued", "running"]);
        }
        let reopened = DownloadManager::open(EventHub::default(), 2, false, path).unwrap();
        assert!(reopened.get("done").is_none());
        assert!(reopened.get("canceled").is_none());
        let failed = reopened.get("failed").expect("失败任务留在队列里等重试");
        assert_eq!(failed.error, "网络错误");
        assert_eq!(failed.previous_error, "上一次失败");
        for id in ["queued", "paused", "running", "processing"] {
            assert!(reopened.get(id).is_some(), "{id} 不属于历史记录");
        }
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn clear_history_leaves_a_read_only_journal_and_records_untouched() {
        let (path, root) = journal_path("clear-history-read-only");
        {
            let manager =
                DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
            manager.insert(sample_task("done", TaskState::Done, 1.0), CancellationToken::new());
        }
        let mut raw: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        raw["entries"][0]["task"]["future_field"] = serde_json::json!(true);
        let body = serde_json::to_vec_pretty(&raw).unwrap();
        fs::write(&path, &body).unwrap();

        let manager = DownloadManager::open(EventHub::default(), 2, false, path.clone()).unwrap();
        assert!(manager.read_only_error().is_some());
        assert!(manager.clear_history().is_err());
        assert!(manager.get("done").is_some(), "写不进去时记录要放回去");
        assert_eq!(fs::read(&path).unwrap(), body, "只读 journal 不能被改写");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn progress_updates_compute_a_fraction() {
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        manager.progress("x", 50, 200);
        let task = manager.get("x").unwrap();
        assert!((task.progress - 0.25).abs() < 1e-9);
        assert_eq!(task.downloaded_bytes, 50);
        assert_eq!(task.total_bytes, 200);
    }

    #[test]
    fn reaching_known_total_enters_processing_before_the_post_download_work() {
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        manager.progress("x", 100, 100);
        let task = manager.get("x").unwrap();
        assert_eq!(task.state, TaskState::Processing);
        assert_eq!(task.progress, 1.0);
        assert_eq!(task.speed_bps, 0.0, "处理阶段不应留着旧下载速度");
    }

    #[test]
    fn progress_without_a_known_total_stays_at_zero() {
        // total=0 时 downloaded/total 是 NaN，前端拿它画进度条会整根消失
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        manager.progress("x", 4096, 0);
        let task = manager.get("x").unwrap();
        assert_eq!(task.progress, 0.0);
        assert_eq!(task.downloaded_bytes, 4096);
    }

    #[test]
    fn progress_broadcasts_are_throttled() {
        // 一次下载每秒上百次回调，全广播会把 WS 打爆
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        let mut rx = manager.hub.subscribe();
        // 第一条永远放行，之后 250ms 内且进度前进不到 1% 的都要被吃掉
        for step in 0..200u64 {
            manager.progress("x", step, 1_000_000);
        }
        let mut seen = 0;
        while rx.try_recv().is_ok() {
            seen += 1;
        }
        assert!(seen <= 2, "200 次回调只该广播出个位数，实际 {seen}");
        assert_eq!(
            manager.get("x").unwrap().downloaded_bytes,
            199,
            "被节流掉的只是广播，任务本身要一直是最新的"
        );
    }

    #[test]
    fn a_one_percent_jump_is_broadcast_immediately() {
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        let mut rx = manager.hub.subscribe();
        manager.progress("x", 1, 100); // 第一条
        manager.progress("x", 2, 100); // +1% → 立刻放行
        let mut seen = 0;
        while rx.try_recv().is_ok() {
            seen += 1;
        }
        assert_eq!(seen, 2, "进度前进 1% 不该等满 250ms");
    }

    #[test]
    fn speed_uses_a_sliding_window_not_the_whole_download() {
        // 累计平均在网络变化时反应太慢：前 3 秒 1 B/s，之后飙到 1000 B/s，
        // 窗口内的读数必须是新的那一段
        let mut samples: VecDeque<(f64, u64)> = VecDeque::new();
        samples.push_back((0.0, 0));
        samples.push_back((10.0, 10));
        samples.push_back((11.0, 1010));
        assert_eq!(window_speed(&mut samples, 11.0), 1000.0);
        assert_eq!(samples.len(), 2, "超出 3 秒窗口的采样要被丢掉");
    }

    #[test]
    fn speed_is_zero_until_there_are_two_usable_samples() {
        let mut samples: VecDeque<(f64, u64)> = VecDeque::new();
        assert_eq!(window_speed(&mut samples, 0.0), 0.0);
        samples.push_back((0.0, 0));
        assert_eq!(window_speed(&mut samples, 0.0), 0.0, "只有一个点算不出速度");
        // 两个点挨得太近，分母趋零会算出天文数字
        samples.push_back((0.001, 8_000_000));
        assert_eq!(window_speed(&mut samples, 0.001), 0.0);
    }

    #[test]
    fn finishing_zeroes_the_speed_and_pins_progress() {
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        manager.progress("x", 500, 1000);
        manager.finish("x", std::path::Path::new("/tmp/不存在的文件.mp3"), Some(7));
        let task = manager.get("x").unwrap();
        assert_eq!(task.state, TaskState::Done);
        assert_eq!(task.progress, 1.0);
        assert_eq!(task.speed_bps, 0.0, "完成的条目不能一直挂着最后的瞬时速度");
        assert_eq!(task.track_id, Some(7));
    }

    #[test]
    fn the_final_suffix_corrects_the_displayed_quality() {
        // provider 可能因为版权把 flac 降级成 mp3，队列里还写着 flac 就是撒谎
        let dir = std::env::temp_dir().join(format!("kdj-dl-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("song.mp3");
        std::fs::write(&path, b"1234567890").unwrap();

        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        manager.finish("x", &path, None);
        let task = manager.get("x").unwrap();
        assert_eq!(task.quality, "mp3");
        assert_eq!(task.downloaded_bytes, 10, "体积以最终文件为准");
        assert_eq!(task.total_bytes, 10);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn remuxed_opus_reports_the_final_format_and_size() {
        let dir = std::env::temp_dir().join(format!("kdj-opus-task-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("song.opus");
        std::fs::write(&path, b"remuxed").unwrap();

        let manager = manager();
        let mut task = sample_task("x", TaskState::Running, 1.0);
        task.total_bytes = 100;
        manager.insert(task, CancellationToken::new());
        manager.finish("x", &path, None);
        let task = manager.get("x").unwrap();
        assert_eq!(task.quality, "opus");
        assert_eq!(task.downloaded_bytes, 7);
        assert_eq!(task.total_bytes, 7, "完成后分母应改成重封装成品体积");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn video_quality_never_gets_overwritten_by_the_container() {
        // 视频那一栏写的是 "1080p"/"audio"，不该被 ".mp4" 改掉
        let manager = manager();
        let mut task = sample_task("v", TaskState::Running, 1.0);
        task.kind = TaskKind::Video;
        task.quality = "1080p".into();
        manager.insert(task, CancellationToken::new());
        manager.finish("v", std::path::Path::new("/tmp/x.mp4"), None);
        assert_eq!(manager.get("v").unwrap().quality, "1080p");
    }

    #[test]
    fn the_queue_is_capped_and_drops_the_oldest_finished_first() {
        let manager = manager();
        // 先放一条正在跑的老任务，它绝不能被裁掉
        manager.insert(
            sample_task("running", TaskState::Running, 0.0),
            CancellationToken::new(),
        );
        for i in 0..MAX_HISTORY + 10 {
            manager.insert(
                sample_task(&format!("done-{i:04}"), TaskState::Done, 1.0 + i as f64),
                CancellationToken::new(),
            );
        }
        let tasks = manager.list();
        assert_eq!(tasks.len(), MAX_HISTORY);
        assert!(
            tasks.iter().any(|task| task.id == "running"),
            "正在跑的任务不能因为超限被丢掉"
        );
        assert!(
            !tasks.iter().any(|task| task.id == "done-0000"),
            "该从最老的终态任务开始丢"
        );
    }

    #[test]
    fn a_full_queue_of_running_tasks_is_not_trimmed() {
        let manager = manager();
        for i in 0..MAX_HISTORY + 5 {
            manager.insert(
                sample_task(&format!("run-{i:04}"), TaskState::Running, i as f64),
                CancellationToken::new(),
            );
        }
        assert_eq!(
            manager.list().len(),
            MAX_HISTORY + 5,
            "没有终态任务可丢时宁可超限，也不能掐掉正在下的"
        );
    }

    #[test]
    fn empty_titles_get_a_placeholder() {
        let task = new_task(
            TaskKind::Audio,
            Platform::Wyy,
            String::new(),
            "",
            "",
            "flac".into(),
            String::new(),
            String::new(),
            String::new(),
        );
        assert_eq!(task.title, "未命名");
    }

    #[test]
    fn download_target_must_exist_and_be_writable() {
        let root = std::env::temp_dir().join(format!(
            "kdj-download-target-{}-{:08x}",
            std::process::id(),
            rand::random::<u32>()
        ));
        assert!(validate_download_target(&root).is_err());
        std::fs::create_dir_all(&root).unwrap();
        validate_download_target(&root).unwrap();
        assert!(
            std::fs::read_dir(&root).unwrap().next().is_none(),
            "写入探针完成后不能在下载目录留下垃圾"
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_downloaded_file_that_failed_to_enter_the_library_is_not_reported_done() {
        let dir = std::env::temp_dir().join(format!("kdj-import-failed-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("kept.mp4");
        std::fs::write(&path, b"complete file").unwrap();

        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Running, 1.0),
            CancellationToken::new(),
        );
        manager.fail_after_download("x", &path, "加入曲库失败");

        let task = manager.get("x").unwrap();
        assert_eq!(task.state, TaskState::Failed, "入库失败不能对用户谎报完成");
        assert_eq!(
            task.path,
            path.to_string_lossy(),
            "成品路径必须保住，方便定位和补救"
        );
        assert_eq!(task.error, "加入曲库失败");
        assert!(task.downloaded_bytes > 0, "已经下完的体积不能清零");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn finishing_a_cancelled_task_does_not_bring_it_back() {
        // 取消是协作式的：点了取消之后最后一块可能正好下完。
        // 不挡住的话队列里会从「已取消」跳回「已完成」，歌还被入了库
        let manager = manager();
        manager.insert(
            sample_task("x", TaskState::Canceled, 1.0),
            CancellationToken::new(),
        );
        manager.finish("x", std::path::Path::new("/tmp/x.mp3"), Some(9));
        let task = manager.get("x").unwrap();
        assert_eq!(task.state, TaskState::Canceled);
        assert_eq!(task.track_id, None, "取消掉的不该入库");
        assert_eq!(task.updated_at, 1.0, "终态任务不该被再写一遍");
    }

    #[test]
    fn setting_the_same_concurrency_keeps_the_current_gate() {
        // 前端改任何一项设置都会 PUT /api/settings。每次都换掉信号量的话，
        // 正在下的那几条还攥着旧闸门的令牌，新闸门却是满额的——并发悄悄翻倍
        let manager = manager();
        let before = manager.permits();
        manager.set_concurrency(3);
        assert!(
            Arc::ptr_eq(&before, &manager.permits()),
            "值没变就不能换闸门"
        );

        manager.set_concurrency(5);
        let after = manager.permits();
        assert!(!Arc::ptr_eq(&before, &after), "值变了才重建");
        assert_eq!(after.available_permits(), 5);

        // 0 会把闸门焊死，一条也下不动
        manager.set_concurrency(0);
        assert_eq!(manager.permits().available_permits(), 1);
    }

    #[test]
    fn video_tasks_start_out_labelled_with_the_bv_number() {
        // 真标题要发一次网络请求才知道，那一跳在任务线程里做；
        // 入队这一刻先挂 BV 号，别让队列面板空一行
        let req = |url: &str, bvid: &str| VideoDownloadRequest {
            url: url.into(),
            bvid: bvid.into(),
            ..Default::default()
        };
        assert_eq!(
            video_placeholder_title(&req("https://b23.tv/x", "BV1")),
            "BV1"
        );
        assert_eq!(
            video_placeholder_title(&req("https://b23.tv/x", "")),
            "https://b23.tv/x"
        );
        assert_eq!(video_placeholder_title(&req("", "")), "视频");
    }

    #[test]
    fn unknown_ids_are_reported_rather_than_panicking() {
        let manager = manager();
        assert!(manager.cancel("nope").is_none());
        assert!(manager.get("nope").is_none());
        manager.progress("nope", 1, 2);
        manager.finish("nope", std::path::Path::new("/tmp/x"), None);
    }

    #[tokio::test]
    async fn tasks_are_held_while_auto_start_is_off() {
        let manager = Arc::new(DownloadManager::new(EventHub::default(), 3, false));
        let cancel = CancellationToken::new();
        let waiter = {
            let manager = manager.clone();
            let cancel = cancel.clone();
            tokio::spawn(async move {
                wait_until_started(&manager, &cancel, manager.start_generation(), true).await
            })
        };
        // 开关关着就该一直挂着
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished(), "自动下载关着时任务必须停在队列里");

        manager.set_auto_start(true);
        assert!(waiter.await.unwrap(), "拨开开关就要放行");
    }

    #[tokio::test]
    async fn a_held_task_that_gets_cancelled_never_starts() {
        // 攒着的任务被取消后，之后拨开开关不能把它复活
        let manager = Arc::new(DownloadManager::new(EventHub::default(), 3, false));
        let cancel = CancellationToken::new();
        cancel.cancel();
        assert!(!wait_until_started(&manager, &cancel, manager.start_generation(), true).await);
    }

    #[tokio::test]
    async fn task_level_hold_ignores_global_auto_start_until_explicit_release() {
        let manager = Arc::new(DownloadManager::new(EventHub::default(), 3, true));
        let cancel = CancellationToken::new();
        let queued_generation = manager.start_generation();
        let waiter = {
            let manager = manager.clone();
            let cancel = cancel.clone();
            tokio::spawn(async move {
                wait_until_started(&manager, &cancel, queued_generation, false).await
            })
        };
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished(), "任务级 hold 必须覆盖全局自动下载");

        manager.release_queued();
        assert!(waiter.await.unwrap(), "显式开始必须仍能放行 held 任务");
    }

    #[tokio::test]
    async fn waiting_for_a_download_slot_is_immediately_cancellable() {
        let manager = Arc::new(DownloadManager::new(EventHub::default(), 1, true));
        let held = manager.permits().acquire_owned().await.unwrap();
        let cancel = CancellationToken::new();
        let waiter = {
            let manager = manager.clone();
            let cancel = cancel.clone();
            tokio::spawn(async move { acquire_download_permit(&manager, &cancel).await.is_some() })
        };
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished(), "并发槽被占用时 worker 应当等待");

        cancel.cancel();
        let acquired = tokio::time::timeout(std::time::Duration::from_secs(1), waiter)
            .await
            .expect("取消后不应继续卡在信号量")
            .unwrap();
        assert!(!acquired);
        drop(held);
    }

    #[tokio::test]
    async fn one_shot_start_does_not_release_future_tasks() {
        let manager = Arc::new(DownloadManager::new(EventHub::default(), 3, false));
        let old_generation = manager.start_generation();
        manager.release_queued();
        assert!(
            wait_until_started(&manager, &CancellationToken::new(), old_generation, true,).await,
            "点击开始应放行点击前已经排队的任务"
        );

        let cancel = CancellationToken::new();
        let future_generation = manager.start_generation();
        let waiter = {
            let manager = manager.clone();
            let cancel = cancel.clone();
            tokio::spawn(async move {
                wait_until_started(&manager, &cancel, future_generation, true).await
            })
        };
        tokio::task::yield_now().await;
        assert!(!waiter.is_finished(), "点击后新加入的任务必须继续排队");
        cancel.cancel();
        assert!(!waiter.await.unwrap());
    }

    #[tokio::test]
    async fn starting_by_id_leaves_other_queued_and_failed_tasks_alone() {
        let base = std::env::temp_dir().join(format!("kdj-start-by-id-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let state = AppState::new(Arc::new(kdj_core::AppConfig::create(
            base.join("data"),
            base.join("downloads"),
            0,
        )))
        .unwrap();
        let manager = Arc::new(DownloadManager::new(EventHub::default(), 3, false));
        let mine = CancellationToken::new();
        let theirs = CancellationToken::new();
        let broken = CancellationToken::new();
        manager.insert(sample_task("mine", TaskState::Queued, 1.0), mine.clone());
        manager.insert(
            sample_task("theirs", TaskState::Queued, 2.0),
            theirs.clone(),
        );
        let mut failed = sample_task("broken", TaskState::Failed, 3.0);
        failed.error = "网络失败".into();
        manager.insert(failed, broken.clone());
        for id in ["mine", "theirs", "broken"] {
            manager.attach_audio_retry(id, sample_audio_retry(false));
        }
        let generation = manager.start_generation();

        // 测试体之后不再 yield，被点名任务的新 worker 随运行时一起丢弃，不会碰 provider。
        assert_eq!(start_tasks(state, manager.clone(), &["mine".into()]), 1);

        assert!(mine.is_cancelled(), "被点名的任务应交给立即开始的新 worker");
        assert_eq!(
            manager.start_generation(),
            generation,
            "按 id 开始不得放行整个队列"
        );
        assert!(!theirs.is_cancelled());
        assert_eq!(manager.get("theirs").unwrap().state, TaskState::Queued);
        assert!(!broken.is_cancelled(), "别人的失败任务不该被顺手重试");
        let failed = manager.get("broken").unwrap();
        assert_eq!(failed.state, TaskState::Failed);
        assert_eq!(failed.error, "网络失败");
        let _ = fs::remove_dir_all(base);
    }
}
