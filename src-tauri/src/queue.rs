use crate::compression_planner::{compute_compression_plan, PlanInput};
use crate::files::{execute_compression, OutcomeStatus};
use crate::hardware_detector::{
    detect_hardware_capabilities, redetect_hardware_capabilities, DetectOptions,
};
use crate::probe::{generate_thumbnail_data_url, probe_file};
use crate::settings::{default_data_dir, SettingsStore};
use crate::types::{
    mb_to_decimal_bytes, AdvancedOptions, AppSettings, AppSettingsPatch, BatchState,
    CompressionOptions, FileCategory, HardwareCapabilities, JobStatus, ProgressEvent, QueueJob,
};
use crate::utils::{classify_file_category, compute_savings};
use crate::video::MAX_VIDEO_ATTEMPTS;
use chrono::Utc;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{watch, Mutex, Semaphore};
use tokio::task::JoinSet;

#[derive(Debug, Clone, PartialEq)]
struct ThrottleSnapshot {
    status: JobStatus,
    percent: f64,
    phase_label: Option<String>,
    pass: Option<u8>,
    attempt: Option<u8>,
    indeterminate: Option<bool>,
}

impl From<&ProgressEvent> for ThrottleSnapshot {
    fn from(evt: &ProgressEvent) -> Self {
        Self {
            status: evt.status,
            percent: evt.percent,
            phase_label: evt.phase_label.clone(),
            pass: evt.pass,
            attempt: evt.attempt,
            indeterminate: evt.indeterminate,
        }
    }
}

#[derive(Debug, Default)]
pub struct ProgressThrottle {
    last: Option<(ThrottleSnapshot, Instant)>,
}

impl ProgressThrottle {
    pub fn new() -> Self {
        Self { last: None }
    }

    pub fn should_emit(&mut self, evt: &ProgressEvent, now: Instant) -> bool {
        let is_terminal = matches!(
            evt.status,
            JobStatus::Completed
                | JobStatus::Error
                | JobStatus::Cancelled
                | JobStatus::Warning
                | JobStatus::Skipped
        ) || evt.percent >= 100.0;

        let should = match &self.last {
            None => true,
            Some((prev, prev_at)) => {
                if is_terminal
                    || prev.status != evt.status
                    || prev.phase_label != evt.phase_label
                    || prev.pass != evt.pass
                    || prev.attempt != evt.attempt
                    || prev.indeterminate != evt.indeterminate
                {
                    true
                } else {
                    let elapsed = now.saturating_duration_since(*prev_at);
                    elapsed >= Duration::from_millis(100)
                        && ((evt.percent - prev.percent).abs() >= 1.0
                            || elapsed >= Duration::from_millis(500))
                }
            }
        };

        if should {
            self.last = Some((ThrottleSnapshot::from(evt), now));
        }
        should
    }
}

fn apply_compression_options(job: &mut QueueJob, opts: &CompressionOptions) {
    if let Some(mb) = opts.target_mb {
        job.target_mb = mb;
        job.target_bytes = opts.target_bytes.unwrap_or_else(|| mb_to_decimal_bytes(mb));
    } else if let Some(b) = opts.target_bytes {
        job.target_bytes = b;
    }
    if let Some(prof) = opts.profile {
        job.profile = prof;
    }
    if let Some(ref patch) = opts.advanced {
        job.advanced.apply_patch(patch.clone());
    }
}

fn probe_concurrency(caps: &HardwareCapabilities) -> usize {
    caps.cpu.threads.clamp(2, 4)
}

pub trait QueueEventSink: Send + Sync {
    fn on_job_update(&self, job: &QueueJob);
    fn on_progress(&self, event: &ProgressEvent);
    fn on_batch_state(&self, state: &BatchState);
    fn on_capabilities(&self, caps: &HardwareCapabilities);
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
    detect_lock: Arc<Mutex<()>>,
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
            detect_lock: Arc::new(Mutex::new(())),
        }
    }

    fn build_detect_options(&self) -> DetectOptions {
        DetectOptions {
            cache_dir: Some(self.data_dir.clone()),
            bundled_bin_dir: self.bundled_bin_dir.clone(),
            ..Default::default()
        }
    }

    pub fn spawn_initial_detection(&self) {
        let me = self.clone();
        tauri::async_runtime::spawn(async move {
            let _ = me.get_capabilities().await;
        });
    }

    pub async fn get_settings(&self) -> AppSettings {
        self.settings_store.load().await
    }

    pub async fn save_settings(&self, patch: AppSettingsPatch) -> AppSettings {
        self.settings_store.apply_and_save(patch).await
    }

    pub async fn get_capabilities(&self) -> HardwareCapabilities {
        if let Some(caps) = self.state.lock().await.capabilities.clone() {
            return caps;
        }
        let _detect_guard = self.detect_lock.lock().await;
        if let Some(caps) = self.state.lock().await.capabilities.clone() {
            return caps;
        }
        let caps = detect_hardware_capabilities(self.build_detect_options()).await;
        self.state.lock().await.capabilities = Some(caps.clone());
        self.sink.on_capabilities(&caps);
        caps
    }

    pub async fn redetect_hardware(&self) -> HardwareCapabilities {
        let _detect_guard = self.detect_lock.lock().await;
        let caps = redetect_hardware_capabilities(self.build_detect_options()).await;
        self.state.lock().await.capabilities = Some(caps.clone());
        self.sink.on_capabilities(&caps);
        caps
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
        let settings = self.get_settings().await;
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

        let sem = Arc::new(Semaphore::new(probe_concurrency(&caps)));
        let caps_arc = Arc::new(caps);
        let advanced_arc = Arc::new(advanced);
        let mut set: JoinSet<(usize, QueueJob)> = JoinSet::new();

        for (idx, p) in paths.into_iter().enumerate() {
            let sem_c = Arc::clone(&sem);
            let caps_c = Arc::clone(&caps_arc);
            let adv_c = Arc::clone(&advanced_arc);
            set.spawn(async move {
                let _permit = sem_c.acquire_owned().await.ok();
                let category_hint = classify_file_category(Path::new(&p));
                let (media, thumb) = if category_hint == FileCategory::Image {
                    tokio::join!(
                        probe_file(&p, &caps_c.ffprobe_path),
                        generate_thumbnail_data_url(
                            &p,
                            FileCategory::Image,
                            &caps_c.ffmpeg_path,
                            None,
                        )
                    )
                } else {
                    let m = probe_file(&p, &caps_c.ffprobe_path).await;
                    let t = generate_thumbnail_data_url(
                        &p,
                        m.category,
                        &caps_c.ffmpeg_path,
                        m.duration_sec,
                    )
                    .await;
                    (m, t)
                };

                let plan = compute_compression_plan(&PlanInput {
                    capabilities: &caps_c,
                    media: &media,
                    target_bytes,
                    profile,
                    advanced: &adv_c,
                });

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
                    advanced: (*adv_c).clone(),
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
                (idx, job)
            });
        }

        let mut indexed = Vec::new();
        while let Some(res) = set.join_next().await {
            if let Ok(item) = res {
                indexed.push(item);
            }
        }
        indexed.sort_by_key(|(idx, _)| *idx);
        let added: Vec<QueueJob> = indexed.into_iter().map(|(_, job)| job).collect();

        if !added.is_empty() {
            {
                let mut st = self.state.lock().await;
                st.jobs.extend(added.iter().cloned());
            }
            for job in &added {
                self.sink.on_job_update(job);
            }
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
                for job in &mut st.jobs {
                    if job.status != JobStatus::Queued {
                        continue;
                    }
                    if let Some(ref ids) = job_ids {
                        if !ids.contains(&job.id) {
                            continue;
                        }
                    }
                    apply_compression_options(job, opts);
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

        let state_ref = Arc::clone(&self.state);
        let sink_ref = Arc::clone(&self.sink);
        let throttle = Arc::new(std::sync::Mutex::new(ProgressThrottle::new()));
        let on_progress: Arc<dyn Fn(ProgressEvent) + Send + Sync> = Arc::new(move |evt| {
            let emit = {
                let mut guard = throttle.lock().unwrap_or_else(|e| e.into_inner());
                guard.should_emit(&evt, Instant::now())
            };
            if !emit {
                return;
            }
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

        let outcome = execute_compression(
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

        job.plan = Some(outcome.plan);
        if let Some(att) = outcome.attempt {
            job.attempt = att;
        }
        job.encoder_used = outcome.encoder_used;
        if outcome.encoder_reason.is_some() {
            job.encoder_reason = outcome.encoder_reason;
        }
        job.compatibility_note = outcome.compatibility_note;
        job.output_path = outcome.output_path;
        job.output_size_bytes = outcome.output_size_bytes;
        job.saved_bytes = outcome.saved_bytes;
        job.saved_percent = outcome.saved_percent;
        job.warning_message = outcome.warning_message;
        job.error_message = outcome.error_message;
        job.ffmpeg_stderr = outcome.ffmpeg_stderr;

        let (status, phase, pct, under_target) = match outcome.status {
            OutcomeStatus::Completed => (JobStatus::Completed, "Done", 100.0, Some(true)),
            OutcomeStatus::Skipped => (JobStatus::Skipped, "Already under limit", 100.0, Some(true)),
            OutcomeStatus::Warning => (JobStatus::Warning, "Over limit", 100.0, Some(false)),
            OutcomeStatus::Cancelled => (JobStatus::Cancelled, "Cancelled", job.progress.percent, None),
            OutcomeStatus::Error => (JobStatus::Error, "Failed", job.progress.percent, Some(false)),
        };
        job.status = status;
        job.progress.status = status;
        job.progress.percent = pct;
        job.progress.phase_label = Some(phase.to_string());
        job.under_target = under_target;
        job.completed_at = Some(Utc::now().to_rfc3339());
        job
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
                apply_compression_options(job, &opts);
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
