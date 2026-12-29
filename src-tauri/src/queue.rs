use crate::compression_planner::{compute_compression_plan, PlanInput};
use crate::files::{compress_audio, compress_general_file, compress_image};
use crate::hardware_detector::{
    detect_hardware_capabilities, redetect_hardware_capabilities, DetectOptions,
};
use crate::probe::{generate_thumbnail_data_url, probe_file};
use crate::settings::{default_data_dir, SettingsStore};
use crate::types::{
    mb_to_decimal_bytes, AdvancedOptions, AppSettings, AppSettingsPatch, BatchState,
    CompressionOptions, FileCategory, HardwareCapabilities, JobStatus, MediaProbeInfo,
    ProgressEvent, QueueJob,
};
use crate::utils::compute_savings;
use crate::video::{compress_video, VideoCompressRequest, MAX_VIDEO_ATTEMPTS};
use chrono::Utc;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::{watch, Mutex};

pub trait QueueEventSink: Send + Sync {
    fn on_job_update(&self, job: &QueueJob);
    fn on_progress(&self, event: &ProgressEvent);
    fn on_batch_state(&self, state: &BatchState);
    fn on_capabilities(&self, caps: &HardwareCapabilities);
}

#[derive(Default)]
pub struct NoopEventSink;
impl QueueEventSink for NoopEventSink {
    fn on_job_update(&self, _job: &QueueJob) {}
    fn on_progress(&self, _event: &ProgressEvent) {}
    fn on_batch_state(&self, _state: &BatchState) {}
    fn on_capabilities(&self, _caps: &HardwareCapabilities) {}
}

struct QueueState {
    jobs: Vec<QueueJob>,
    capabilities: Option<HardwareCapabilities>,
    running: bool,
    active_job_id: Option<String>,
    cancel_senders: HashMap<String, watch::Sender<bool>>,
    batch_cancelled: bool,
}

#[derive(Clone)]
pub struct CompressionQueue {
    data_dir: PathBuf,
    bundled_bin_dir: Option<PathBuf>,
    settings_store: SettingsStore,
    sink: Arc<dyn QueueEventSink>,
    state: Arc<Mutex<QueueState>>,
}

impl CompressionQueue {
    pub fn new(
        data_dir: Option<PathBuf>,
        bundled_bin_dir: Option<PathBuf>,
        sink: Arc<dyn QueueEventSink>,
    ) -> Self {
        let dir = data_dir.unwrap_or_else(default_data_dir);
        let settings_store = SettingsStore::new(&dir);
        Self {
            data_dir: dir,
            bundled_bin_dir,
            settings_store,
            sink,
            state: Arc::new(Mutex::new(QueueState {
                jobs: Vec::new(),
                capabilities: None,
                running: false,
                active_job_id: None,
                cancel_senders: HashMap::new(),
                batch_cancelled: false,
            })),
        }
    }

    pub fn spawn_initial_detection(&self) {
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            let _ = me.get_capabilities().await;
        });
    }

    pub fn get_settings(&self) -> AppSettings {
        self.settings_store.load()
    }

    pub fn save_settings(&self, patch: AppSettingsPatch) -> AppSettings {
        self.settings_store.apply_and_save(patch)
    }

    pub async fn get_capabilities(&self) -> HardwareCapabilities {
        if let Some(caps) = self.state.lock().await.capabilities.clone() {
            return caps;
        }
        let caps = detect_hardware_capabilities(DetectOptions {
            cache_dir: Some(self.data_dir.clone()),
            bundled_bin_dir: self.bundled_bin_dir.clone(),
            ..Default::default()
        })
        .await;
        self.state.lock().await.capabilities = Some(caps.clone());
        self.sink.on_capabilities(&caps);
        caps
    }

    pub async fn redetect_hardware(&self) -> HardwareCapabilities {
        let caps = redetect_hardware_capabilities(DetectOptions {
            cache_dir: Some(self.data_dir.clone()),
            bundled_bin_dir: self.bundled_bin_dir.clone(),
            ..Default::default()
        })
        .await;
        self.state.lock().await.capabilities = Some(caps.clone());
        self.sink.on_capabilities(&caps);
        caps
    }

    pub async fn inspect_files(&self, paths: Vec<String>) -> Vec<MediaProbeInfo> {
        let caps = self.get_capabilities().await;
        let mut results = Vec::with_capacity(paths.len());
        for p in paths {
            results.push(probe_file(&p, &caps.ffprobe_path).await);
        }
        results
    }

    pub async fn get_jobs(&self) -> Vec<QueueJob> {
        self.state.lock().await.jobs.clone()
    }

    fn compute_batch_state(st: &QueueState) -> BatchState {
        let mut queued_jobs = 0usize;
        let mut completed_jobs = 0usize;
        let mut warning_jobs = 0usize;
        let mut error_jobs = 0usize;
        let mut total_input = 0u64;
        let mut total_output = 0u64;
        let mut progress_sum = 0.0f64;
        let mut eta_sec: Option<f64> = None;

        for job in &st.jobs {
            total_input += job.original_size_bytes;
            match job.status {
                JobStatus::Queued => queued_jobs += 1,
                JobStatus::Completed | JobStatus::Skipped => {
                    completed_jobs += 1;
                    progress_sum += 100.0;
                    total_output += job.output_size_bytes.unwrap_or(job.original_size_bytes);
                }
                JobStatus::Warning => {
                    warning_jobs += 1;
                    progress_sum += 100.0;
                    total_output += job.output_size_bytes.unwrap_or(job.original_size_bytes);
                }
                JobStatus::Error | JobStatus::Cancelled => {
                    error_jobs += 1;
                    progress_sum += 100.0;
                }
                JobStatus::Probing | JobStatus::Compressing | JobStatus::Retrying => {
                    progress_sum += job.progress.percent.clamp(0.0, 99.9);
                    if let Some(e) = job.progress.eta_sec {
                        eta_sec = Some(e);
                    }
                }
            }
        }

        let total_jobs = st.jobs.len();
        let overall_percent = if total_jobs > 0 {
            ((progress_sum / total_jobs as f64) * 10.0).round() / 10.0
        } else {
            0.0
        };
        let (total_saved_bytes, total_saved_percent) = if total_output > 0 && total_input > 0 {
            // Only compute saved bytes across finished items
            let finished_in: u64 = st
                .jobs
                .iter()
                .filter(|j| {
                    matches!(
                        j.status,
                        JobStatus::Completed | JobStatus::Skipped | JobStatus::Warning
                    )
                })
                .map(|j| j.original_size_bytes)
                .sum();
            compute_savings(finished_in, total_output)
        } else {
            (0, 0.0)
        };

        BatchState {
            running: st.running,
            active_job_id: st.active_job_id.clone(),
            total_jobs,
            queued_jobs,
            completed_jobs,
            warning_jobs,
            error_jobs,
            overall_percent,
            eta_sec,
            total_input_bytes: total_input,
            total_output_bytes: total_output,
            total_saved_bytes,
            total_saved_percent,
        }
    }

    async fn emit_batch_state(&self) {
        let bs = {
            let st = self.state.lock().await;
            Self::compute_batch_state(&st)
        };
        self.sink.on_batch_state(&bs);
    }

    pub async fn enqueue_files(
        &self,
        paths: Vec<String>,
        options: Option<CompressionOptions>,
    ) -> Vec<QueueJob> {
        let settings = self.get_settings();
        let caps = self.get_capabilities().await;
        let target_mb = options
            .as_ref()
            .and_then(|o| o.target_mb)
            .unwrap_or(settings.target_mb);
        let target_bytes = options
            .as_ref()
            .and_then(|o| o.target_bytes)
            .unwrap_or_else(|| mb_to_decimal_bytes(target_mb));
        let profile = options
            .as_ref()
            .and_then(|o| o.profile)
            .unwrap_or(settings.profile);
        let mut advanced: AdvancedOptions = settings.advanced_options.clone();
        if let Some(patch) = options.and_then(|o| o.advanced) {
            advanced.apply_patch(patch);
        }

        let mut added = Vec::new();
        for p in paths {
            let media = probe_file(&p, &caps.ffprobe_path).await;
            let plan = compute_compression_plan(&PlanInput {
                capabilities: &caps,
                media: &media,
                target_bytes,
                profile,
                advanced: &advanced,
            });
            let thumb = generate_thumbnail_data_url(
                &p,
                media.category,
                &caps.ffmpeg_path,
                media.duration_sec,
            )
            .await;

            let id = uuid::Uuid::new_v4().to_string();
            let category = media.category;
            let job = QueueJob {
                id: id.clone(),
                input_path: p,
                file_name: media.file_name.clone(),
                category,
                original_size_bytes: media.size_bytes,
                output_path: None,
                output_size_bytes: None,
                saved_bytes: None,
                saved_percent: None,
                under_target: None,
                status: JobStatus::Queued,
                target_bytes,
                target_mb,
                profile,
                advanced: advanced.clone(),
                media: Some(media),
                encoder_reason: Some(plan.encoder_selection.reason.clone()),
                compatibility_note: plan.encoder_selection.compatibility_note.clone(),
                plan: Some(plan),
                progress: ProgressEvent {
                    job_id: id,
                    status: JobStatus::Queued,
                    percent: 0.0,
                    indeterminate: None,
                    pass: None,
                    total_passes: None,
                    attempt: None,
                    max_attempts: None,
                    speed: None,
                    eta_sec: None,
                    current_out_bytes: None,
                    phase_label: Some("Queued".to_string()),
                },
                attempt: 0,
                max_attempts: if category == FileCategory::Video {
                    MAX_VIDEO_ATTEMPTS
                } else {
                    2
                },
                encoder_used: None,
                thumbnail_data_url: thumb,
                warning_message: None,
                error_message: None,
                ffmpeg_stderr: None,
                created_at: Utc::now().to_rfc3339(),
                started_at: None,
                completed_at: None,
            };

            self.state.lock().await.jobs.push(job.clone());
            self.sink.on_job_update(&job);
            added.push(job);
        }

        self.emit_batch_state().await;
        added
    }

    pub async fn start_compression(
        &self,
        job_ids: Option<Vec<String>>,
        options: Option<CompressionOptions>,
    ) {
        let should_spawn = {
            let mut st = self.state.lock().await;
            if let Some(opts) = &options {
                let target_mb = opts.target_mb;
                let target_bytes = opts.target_bytes;
                let profile = opts.profile;
                let adv_patch = opts.advanced.clone();
                for job in &mut st.jobs {
                    if job.status != JobStatus::Queued {
                        continue;
                    }
                    if let Some(ref ids) = job_ids {
                        if !ids.contains(&job.id) {
                            continue;
                        }
                    }
                    if let Some(mb) = target_mb {
                        job.target_mb = mb;
                        job.target_bytes = target_bytes.unwrap_or_else(|| mb_to_decimal_bytes(mb));
                    } else if let Some(b) = target_bytes {
                        job.target_bytes = b;
                    }
                    if let Some(prof) = profile {
                        job.profile = prof;
                    }
                    if let Some(ref patch) = adv_patch {
                        job.advanced.apply_patch(patch.clone());
                    }
                }
            }

            if st.running {
                false
            } else {
                st.running = true;
                st.batch_cancelled = false;
                true
            }
        };

        if !should_spawn {
            return;
        }

        self.emit_batch_state().await;
        let me = self.clone();
        tokio::spawn(async move {
            me.run_worker_loop(job_ids).await;
        });
    }

    async fn run_worker_loop(&self, filter_ids: Option<Vec<String>>) {
        loop {
            let next_job = {
                let mut st = self.state.lock().await;
                if st.batch_cancelled {
                    st.running = false;
                    st.active_job_id = None;
                    None
                } else {
                    let pos = st.jobs.iter().position(|j| {
                        j.status == JobStatus::Queued
                            && filter_ids
                                .as_ref()
                                .map(|ids| ids.contains(&j.id))
                                .unwrap_or(true)
                    });
                    if let Some(idx) = pos {
                        let id = st.jobs[idx].id.clone();
                        st.active_job_id = Some(id.clone());
                        st.jobs[idx].status = JobStatus::Probing;
                        st.jobs[idx].started_at = Some(Utc::now().to_rfc3339());
                        let (tx, rx) = watch::channel(false);
                        st.cancel_senders.insert(id, tx);
                        Some((st.jobs[idx].clone(), rx))
                    } else {
                        st.running = false;
                        st.active_job_id = None;
                        None
                    }
                }
            };

            let Some((job, cancel_rx)) = next_job else {
                self.emit_batch_state().await;
                break;
            };

            self.sink.on_job_update(&job);
            self.emit_batch_state().await;

            let updated = self.execute_single_job(job, cancel_rx).await;

            {
                let mut st = self.state.lock().await;
                st.cancel_senders.remove(&updated.id);
                if let Some(slot) = st.jobs.iter_mut().find(|j| j.id == updated.id) {
                    *slot = updated.clone();
                }
            }
            self.sink.on_job_update(&updated);
            self.emit_batch_state().await;
        }
    }

    async fn execute_single_job(
        &self,
        mut job: QueueJob,
        cancel_rx: watch::Receiver<bool>,
    ) -> QueueJob {
        let caps = self.get_capabilities().await;
        let media = match job.media.clone() {
            Some(m) => m,
            None => probe_file(&job.input_path, &caps.ffprobe_path).await,
        };
        job.media = Some(media.clone());

        let plan = compute_compression_plan(&PlanInput {
            capabilities: &caps,
            media: &media,
            target_bytes: job.target_bytes,
            profile: job.profile,
            advanced: &job.advanced,
        });
        job.plan = Some(plan.clone());
        job.encoder_reason = Some(plan.encoder_selection.reason.clone());
        job.compatibility_note = plan.encoder_selection.compatibility_note.clone();

        // Skip if already strictly under target limit
        if let Some(ref reason) = plan.skip_reason {
            job.status = JobStatus::Skipped;
            job.output_path = Some(job.input_path.clone());
            job.output_size_bytes = Some(media.size_bytes);
            job.saved_bytes = Some(0);
            job.saved_percent = Some(0.0);
            job.under_target = Some(true);
            job.warning_message = Some(reason.clone());
            job.progress.status = JobStatus::Skipped;
            job.progress.percent = 100.0;
            job.progress.phase_label = Some("Already under limit".to_string());
            job.completed_at = Some(Utc::now().to_rfc3339());
            return job;
        }

        if media.category != FileCategory::Other
            && media.category != FileCategory::Archive
            && (!caps.ffmpeg_available || !caps.ffprobe_available)
        {
            job.status = JobStatus::Error;
            job.error_message = Some(
                "FFmpeg / ffprobe not found. Install FFmpeg or use the packaged MSI installer."
                    .to_string(),
            );
            job.completed_at = Some(Utc::now().to_rfc3339());
            return job;
        }

        let state_ref = Arc::clone(&self.state);
        let sink_ref = Arc::clone(&self.sink);
        let on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync> = Arc::new(move |evt| {
            // Update stored job progress best-effort without blocking async threads
            if let Ok(mut st) = state_ref.try_lock() {
                if let Some(slot) = st.jobs.iter_mut().find(|j| j.id == evt.job_id) {
                    slot.progress = evt.clone();
                    slot.status = evt.status;
                    if let Some(att) = evt.attempt {
                        slot.attempt = att;
                    }
                }
            }
            sink_ref.on_progress(&evt);
        });

        match media.category {
            FileCategory::Video => {
                let res = compress_video(VideoCompressRequest {
                    job_id: &job.id,
                    input_path: &job.input_path,
                    media: &media,
                    target_bytes: job.target_bytes,
                    profile: job.profile,
                    advanced: &job.advanced,
                    capabilities: &caps,
                    cancel: cancel_rx,
                    on_progress,
                })
                .await;
                job.attempt = res.attempt;
                job.plan = Some(res.plan);
                job.encoder_used = Some(res.encoder_used.as_str().to_string());
                job.encoder_reason = Some(res.encoder_reason);
                job.compatibility_note = res.compatibility_note;
                job.ffmpeg_stderr = res.ffmpeg_stderr;
                job.warning_message = res.warning_message;
                if res.aborted {
                    job.status = JobStatus::Cancelled;
                    job.error_message = Some("Cancelled".to_string());
                    job.progress.phase_label = Some("Cancelled".to_string());
                } else if res.success && res.under_target {
                    let out_bytes = res.output_size_bytes;
                    let (saved, pct) = compute_savings(job.original_size_bytes, out_bytes);
                    job.status = JobStatus::Completed;
                    job.output_path = res.output_path.map(|p| p.to_string_lossy().to_string());
                    job.output_size_bytes = Some(out_bytes);
                    job.saved_bytes = Some(saved);
                    job.saved_percent = Some(pct);
                    job.under_target = Some(true);
                    job.progress.status = JobStatus::Completed;
                    job.progress.percent = 100.0;
                    job.progress.phase_label = Some("Done".to_string());
                } else {
                    job.status = JobStatus::Error;
                    job.output_size_bytes = (res.output_size_bytes > 0).then_some(res.output_size_bytes);
                    job.under_target = Some(false);
                    job.error_message = res.error_message;
                    job.progress.status = JobStatus::Error;
                    job.progress.phase_label = Some("Failed".to_string());
                }
            }
            FileCategory::Image => {
                let res = compress_image(
                    &job.id,
                    &job.input_path,
                    &media,
                    job.target_bytes,
                    job.profile,
                    &job.advanced,
                    &caps,
                    cancel_rx,
                    on_progress,
                )
                .await;
                Self::apply_file_result(&mut job, res);
            }
            FileCategory::Audio => {
                let res = compress_audio(
                    &job.id,
                    &job.input_path,
                    &media,
                    job.target_bytes,
                    job.profile,
                    &job.advanced,
                    &caps,
                    cancel_rx,
                    on_progress,
                )
                .await;
                Self::apply_file_result(&mut job, res);
            }
            FileCategory::Archive | FileCategory::Other => {
                let res = compress_general_file(
                    &job.id,
                    &job.input_path,
                    job.target_bytes,
                    &job.advanced,
                    cancel_rx,
                    on_progress,
                )
                .await;
                Self::apply_file_result(&mut job, res);
            }
        }

        job.completed_at = Some(Utc::now().to_rfc3339());
        job
    }

    fn apply_file_result(job: &mut QueueJob, res: crate::files::FileCompressResult) {
        job.encoder_used = Some(res.encoder_used);
        if !res.encoder_reason.is_empty() {
            job.encoder_reason = Some(res.encoder_reason);
        }
        job.ffmpeg_stderr = res.ffmpeg_stderr;
        job.warning_message = res.warning_message;
        if res.aborted {
            job.status = JobStatus::Cancelled;
            job.error_message = Some("Cancelled".to_string());
            job.progress.status = JobStatus::Cancelled;
            job.progress.phase_label = Some("Cancelled".to_string());
        } else if res.success && res.under_target {
            let (saved, pct) = compute_savings(job.original_size_bytes, res.output_size_bytes);
            job.status = JobStatus::Completed;
            job.output_path = res.output_path.map(|p| p.to_string_lossy().to_string());
            job.output_size_bytes = Some(res.output_size_bytes);
            job.saved_bytes = Some(saved);
            job.saved_percent = Some(pct);
            job.under_target = Some(true);
            job.progress.status = JobStatus::Completed;
            job.progress.percent = 100.0;
            job.progress.phase_label = Some("Done".to_string());
        } else if res.warning {
            let (saved, pct) = compute_savings(job.original_size_bytes, res.output_size_bytes);
            job.status = JobStatus::Warning;
            job.output_size_bytes = (res.output_size_bytes > 0).then_some(res.output_size_bytes);
            job.saved_bytes = Some(saved);
            job.saved_percent = Some(pct);
            job.under_target = Some(false);
            job.progress.status = JobStatus::Warning;
            job.progress.percent = 100.0;
            job.progress.phase_label = Some("Over limit".to_string());
        } else {
            job.status = JobStatus::Error;
            job.output_size_bytes = (res.output_size_bytes > 0).then_some(res.output_size_bytes);
            job.under_target = Some(false);
            job.error_message = res.error_message;
            job.progress.status = JobStatus::Error;
            job.progress.phase_label = Some("Failed".to_string());
        }
    }

    pub async fn cancel_all(&self) {
        let mut st = self.state.lock().await;
        st.batch_cancelled = true;
        for tx in st.cancel_senders.values() {
            let _ = tx.send(true);
        }
        drop(st);
        self.emit_batch_state().await;
    }

    pub async fn cancel_job(&self, id: &str) {
        let mut st = self.state.lock().await;
        if let Some(tx) = st.cancel_senders.get(id) {
            let _ = tx.send(true);
        } else if let Some(job) = st.jobs.iter_mut().find(|j| j.id == id && j.status == JobStatus::Queued) {
            job.status = JobStatus::Cancelled;
            job.progress.status = JobStatus::Cancelled;
            job.progress.phase_label = Some("Cancelled".to_string());
            let cloned = job.clone();
            drop(st);
            self.sink.on_job_update(&cloned);
            self.emit_batch_state().await;
        }
    }

    pub async fn retry_job(
        &self,
        id: &str,
        overrides: Option<CompressionOptions>,
    ) -> Option<QueueJob> {
        let updated = {
            let mut st = self.state.lock().await;
            let job = st.jobs.iter_mut().find(|j| j.id == id)?;
            if let Some(opts) = overrides {
                if let Some(mb) = opts.target_mb {
                    job.target_mb = mb;
                    job.target_bytes = opts.target_bytes.unwrap_or_else(|| mb_to_decimal_bytes(mb));
                } else if let Some(b) = opts.target_bytes {
                    job.target_bytes = b;
                }
                if let Some(prof) = opts.profile {
                    job.profile = prof;
                }
                if let Some(patch) = opts.advanced {
                    job.advanced.apply_patch(patch);
                }
            }
            job.status = JobStatus::Queued;
            job.error_message = None;
            job.warning_message = None;
            job.ffmpeg_stderr = None;
            job.output_path = None;
            job.output_size_bytes = None;
            job.saved_bytes = None;
            job.saved_percent = None;
            job.under_target = None;
            job.attempt = 0;
            job.progress.status = JobStatus::Queued;
            job.progress.percent = 0.0;
            job.progress.phase_label = Some("Queued".to_string());
            job.clone()
        };
        self.sink.on_job_update(&updated);
        self.emit_batch_state().await;
        self.start_compression(Some(vec![id.to_string()]), None).await;
        Some(updated)
    }

    pub async fn remove_job(&self, id: &str) {
        {
            let mut st = self.state.lock().await;
            if let Some(tx) = st.cancel_senders.get(id) {
                let _ = tx.send(true);
            }
            st.jobs.retain(|j| j.id != id);
        }
        self.emit_batch_state().await;
    }

    pub async fn clear_done(&self) {
        {
            let mut st = self.state.lock().await;
            st.jobs.retain(|j| {
                matches!(
                    j.status,
                    JobStatus::Queued
                        | JobStatus::Probing
                        | JobStatus::Compressing
                        | JobStatus::Retrying
                )
            });
        }
        self.emit_batch_state().await;
    }
}
