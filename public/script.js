const form = document.getElementById('clipForm');
const statusEl = document.getElementById('status');
const resultEl = document.getElementById('result');
const submitBtn = document.getElementById('submitBtn');
const previewVideo = document.getElementById('previewVideo');
const downloadLink = document.getElementById('downloadLink');
const videoInput = document.getElementById('videoInput');
const uploadZone = document.getElementById('uploadZone');
const uploadTitle = document.getElementById('uploadTitle');
const fileDetails = document.getElementById('fileDetails');
const buttonLabel = submitBtn.querySelector('.button-label');
const recentList = document.getElementById('recentList');
const refreshClipsButton = document.getElementById('refreshClips');
const uploadTab = document.getElementById('uploadTab');
const linkTab = document.getElementById('linkTab');
const uploadPanel = document.getElementById('uploadPanel');
const linkPanel = document.getElementById('linkPanel');
const sourceUrlInput = document.getElementById('sourceUrl');
const autoHighlightInput = document.getElementById('autoHighlight');
const audioPunchInput = document.getElementById('audioPunch');
const startTimeInput = document.getElementById('startTime');
const startTimeField = document.getElementById('startTimeField');
const startTimeHint = document.getElementById('startTimeHint');
const durationInput = document.getElementById('duration');
const libraryCountBadge = document.getElementById('libraryCountBadge');

// Progress Bar & Multi-Stage Elements
const progressContainer = document.getElementById('progressContainer');
const progressTitle = document.getElementById('progressTitle');
const progressPercent = document.getElementById('progressPercent');
const progressFill = document.getElementById('progressFill');
const progressSubtext = document.getElementById('progressSubtext');
const cancelJobBtn = document.getElementById('cancelJobBtn');
const stepFetch = document.getElementById('stepFetch');
const stepScan = document.getElementById('stepScan');
const stepRender = document.getElementById('stepRender');
const stepDone = document.getElementById('stepDone');

const ACTIVE_JOB_STORAGE_KEY = 'viceclip_active_job';
let activeJobId = null;
let currentEventSource = null;

let sourceMode = 'upload';

const navItems = [...document.querySelectorAll('.side-nav .nav-item')];
const navSections = navItems.map((item) => document.querySelector(item.getAttribute('href'))).filter(Boolean);

function setActiveNavItem(sectionId) {
  navItems.forEach((item) => {
    const isActive = item.getAttribute('href') === `#${sectionId}`;
    item.classList.toggle('active', isActive);
    if (isActive) item.setAttribute('aria-current', 'location');
    else item.removeAttribute('aria-current');
  });
}

navItems.forEach((item) => {
  item.addEventListener('click', (event) => {
    event.preventDefault();
    const target = document.querySelector(item.getAttribute('href'));
    if (!target) return;

    history.pushState(null, '', item.getAttribute('href'));
    setActiveNavItem(target.id);
    target.scrollIntoView({
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
      block: 'start'
    });
  });
});

let scrollUpdateScheduled = false;
window.addEventListener('scroll', () => {
  if (scrollUpdateScheduled) return;
  scrollUpdateScheduled = true;

  window.requestAnimationFrame(() => {
    const recentSection = document.getElementById('recent');
    const activeSection = recentSection.getBoundingClientRect().top <= window.innerHeight * 0.45
      ? recentSection
      : navSections[0];
    setActiveNavItem(activeSection.id);
    scrollUpdateScheduled = false;
  });
}, { passive: true });

window.addEventListener('popstate', () => {
  const target = navSections.find((section) => `#${section.id}` === window.location.hash);
  if (!target) return;
  setActiveNavItem(target.id);
  target.scrollIntoView({
    behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    block: 'start'
  });
});

const initialSection = navItems.find((item) => item.getAttribute('href') === window.location.hash);
if (initialSection) setActiveNavItem(initialSection.getAttribute('href').slice(1));

function formatClipDate(value) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short'
  }).format(new Date(value));
}

function formatFileSize(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderRecentClips(clips) {
  recentList.replaceChildren();

  if (libraryCountBadge) {
    if (clips.length > 0) {
      libraryCountBadge.textContent = clips.length;
      libraryCountBadge.hidden = false;
    } else {
      libraryCountBadge.hidden = true;
    }
  }

  if (clips.length === 0) {
    const emptyMessage = document.createElement('p');
    emptyMessage.className = 'recent-message';
    emptyMessage.textContent = 'No clips yet. Create your first vertical clip and it will show up here.';
    recentList.append(emptyMessage);
    return;
  }

  const clipGrid = document.createElement('div');
  clipGrid.className = 'recent-grid';

  clips.forEach((clip, index) => {
    const card = document.createElement('article');
    card.className = 'recent-card';

    // Dynamic Framing Preset Badge
    const badge = document.createElement('span');
    const framingType = clip.framing || 'blur';
    const badgeText = framingType === 'crop' ? 'FULL CROP' : framingType === 'split' ? 'SPLIT CAM' : 'BLUR BG';
    badge.className = `recent-badge badge-${framingType}`;
    badge.textContent = badgeText;

    const video = document.createElement('video');
    video.controls = true;
    video.preload = 'metadata';
    video.playsInline = true;
    video.src = clip.clipUrl;
    video.setAttribute('aria-label', `Recent clip ${index + 1}`);

    const details = document.createElement('div');
    details.className = 'recent-card-details';

    const info = document.createElement('div');
    info.className = 'recent-card-info';
    const title = document.createElement('strong');
    title.textContent = `Vertical clip ${String(index + 1).padStart(2, '0')}`;
    const metadata = document.createElement('span');
    metadata.textContent = `${formatClipDate(clip.createdAt)} · ${formatFileSize(clip.size)}`;
    info.append(title, metadata);

    // Actions toolbar: Download, Copy link, Delete
    const actions = document.createElement('div');
    actions.className = 'recent-actions';

    // 1. Download Action
    const download = document.createElement('a');
    download.className = 'recent-btn download-btn-icon';
    download.href = clip.clipUrl;
    download.download = `gta6-clip-${index + 1}.mp4`;
    download.setAttribute('aria-label', `Download vertical clip ${index + 1}`);
    download.setAttribute('title', 'Download MP4');
    download.innerHTML = '<span aria-hidden="true">↓</span>';

    // 2. Copy Link Action
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'recent-btn copy-btn-icon';
    copyBtn.setAttribute('aria-label', 'Copy clip link');
    copyBtn.setAttribute('title', 'Copy link to clipboard');
    copyBtn.innerHTML = '<span aria-hidden="true">🔗</span>';
    copyBtn.addEventListener('click', async () => {
      const fullUrl = new URL(clip.clipUrl, window.location.href).href;
      try {
        await navigator.clipboard.writeText(fullUrl);
        copyBtn.classList.add('copied');
        copyBtn.innerHTML = '<span aria-hidden="true">✓</span>';
        setTimeout(() => {
          copyBtn.classList.remove('copied');
          copyBtn.innerHTML = '<span aria-hidden="true">🔗</span>';
        }, 1600);
      } catch (e) {
        prompt('Copy clip link:', fullUrl);
      }
    });

    // 3. Delete Action
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'recent-btn delete-btn-icon';
    deleteBtn.setAttribute('aria-label', 'Delete clip');
    deleteBtn.setAttribute('title', 'Delete clip');
    deleteBtn.innerHTML = '<span aria-hidden="true">🗑</span>';
    deleteBtn.addEventListener('click', async () => {
      const clipName = `Vertical clip ${String(index + 1).padStart(2, '0')}`;
      if (!confirm(`Delete ${clipName} permanently?`)) return;

      deleteBtn.disabled = true;
      try {
        const filename = clip.filename || clip.clipUrl.split('/').pop();
        const res = await fetch(`/api/clips/${filename}`, { method: 'DELETE' });
        const resData = await res.json();
        if (!res.ok) throw new Error(resData.error || 'Failed to delete clip.');

        if (previewVideo && previewVideo.src && previewVideo.src.includes(filename)) {
          resultEl.hidden = true;
          previewVideo.removeAttribute('src');
          previewVideo.load();
        }

        card.style.opacity = '0.3';
        card.style.transform = 'scale(0.95)';
        setTimeout(() => loadRecentClips(), 200);
      } catch (err) {
        alert(`Could not delete clip: ${err.message}`);
        deleteBtn.disabled = false;
      }
    });

    actions.append(download, copyBtn, deleteBtn);
    details.append(info, actions);
    card.append(badge, video, details);
    clipGrid.append(card);
  });

  recentList.append(clipGrid);
}

async function loadRecentClips() {
  refreshClipsButton.disabled = true;
  recentList.replaceChildren();
  const loadingMessage = document.createElement('p');
  loadingMessage.className = 'recent-message';
  loadingMessage.textContent = 'Loading your clips…';
  recentList.append(loadingMessage);

  try {
    const response = await fetch('/api/clips');
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Could not load recent clips.');
    renderRecentClips(data.clips);
  } catch (error) {
    const errorMessage = document.createElement('p');
    errorMessage.className = 'recent-message recent-error';
    errorMessage.textContent = `Could not load recent clips: ${error.message}`;
    recentList.replaceChildren(errorMessage);
  } finally {
    refreshClipsButton.disabled = false;
  }
}

function showFile(file) {
  if (!file) return;
  setSourceMode('upload');
  uploadTitle.textContent = file.name;
  fileDetails.textContent = `${(file.size / (1024 * 1024)).toFixed(1)} MB · Ready to clip`;
  resultEl.hidden = true;
  statusEl.textContent = '';
  statusEl.removeAttribute('data-error');
}

function setSourceMode(mode) {
  sourceMode = mode;
  const isUpload = mode === 'upload';
  uploadTab.classList.toggle('active', isUpload);
  uploadTab.setAttribute('aria-selected', String(isUpload));
  uploadTab.tabIndex = isUpload ? 0 : -1;
  linkTab.classList.toggle('active', !isUpload);
  linkTab.setAttribute('aria-selected', String(!isUpload));
  linkTab.tabIndex = isUpload ? -1 : 0;
  uploadPanel.hidden = !isUpload;
  linkPanel.hidden = isUpload;
}

function handleSourceTabKeydown(event) {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const nextMode = event.key === 'Home' || event.key === 'ArrowLeft'
    ? 'upload'
    : 'link';
  setSourceMode(nextMode);
  (nextMode === 'upload' ? uploadTab : linkTab).focus();
}

function updateHighlightState() {
  if (!autoHighlightInput) return;
  const isAuto = autoHighlightInput.checked;
  if (startTimeField) {
    startTimeField.classList.toggle('disabled-field', isAuto);
  }
  if (startTimeInput) {
    startTimeInput.disabled = isAuto;
  }
  if (startTimeHint) {
    startTimeHint.textContent = isAuto
      ? 'Auto-detected by AI hype scan'
      : 'HH:MM:SS';
  }
}

// Progress Bar & Multi-Stage State Management
function updateProgressUI({ stage, percent, title, message }) {
  if (percent !== undefined) {
    const safePercent = Math.min(100, Math.max(0, Math.round(percent)));
    progressPercent.textContent = `${safePercent}%`;
    progressFill.style.width = `${safePercent}%`;
    const track = progressContainer.querySelector('.progress-track');
    if (track) track.setAttribute('aria-valuenow', safePercent);
  }

  if (title) progressTitle.textContent = title;
  if (message) progressSubtext.textContent = message;

  if (stage) {
    stepFetch.className = 'stage-step';
    stepScan.className = 'stage-step';
    stepRender.className = 'stage-step';
    stepDone.className = 'stage-step';

    if (stage === 'fetch') {
      stepFetch.classList.add('active');
    } else if (stage === 'scan') {
      stepFetch.classList.add('completed');
      stepScan.classList.add('active');
    } else if (stage === 'render') {
      stepFetch.classList.add('completed');
      stepScan.classList.add('completed');
      stepRender.classList.add('active');
    } else if (stage === 'done') {
      stepFetch.classList.add('completed');
      stepScan.classList.add('completed');
      stepRender.classList.add('completed');
      stepDone.classList.add('completed');
    }
  }
}

function saveActiveJob(jobInfo) {
  try {
    localStorage.setItem(ACTIVE_JOB_STORAGE_KEY, JSON.stringify(jobInfo));
  } catch {
    // Ignore storage quota / private mode errors
  }
}

function clearActiveJob() {
  activeJobId = null;
  if (cancelJobBtn) {
    cancelJobBtn.hidden = true;
    cancelJobBtn.disabled = false;
  }
  try {
    localStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

if (cancelJobBtn) {
  cancelJobBtn.addEventListener('click', async () => {
    if (!activeJobId) return;
    cancelJobBtn.disabled = true;
    progressSubtext.textContent = 'Cancelling job and cleaning up temporary files…';
    try {
      await fetch(`/api/jobs/${encodeURIComponent(activeJobId)}/cancel`, { method: 'POST' });
    } catch {
      // SSE stream or reconnect will settle state
    }
  });
}

// Connect to Server-Sent Events stream for background job (with auto-reconnect)
function trackJobProgress(jobId) {
  activeJobId = jobId;
  if (cancelJobBtn) {
    cancelJobBtn.hidden = false;
    cancelJobBtn.disabled = false;
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let reconnectAttempts = 0;
    const maxReconnects = 5;
    let reconnectTimer = null;

    function connect() {
      if (settled) return;
      if (currentEventSource) {
        currentEventSource.close();
      }

      const eventSource = new EventSource(`/api/jobs/${encodeURIComponent(jobId)}/progress`);
      currentEventSource = eventSource;

      eventSource.onmessage = (event) => {
        reconnectAttempts = 0;
        try {
          const data = JSON.parse(event.data);
          updateProgressUI(data);

          if (data.done) {
            settled = true;
            eventSource.close();
            currentEventSource = null;
            clearActiveJob();
            resolve(data.result);
          } else if (data.error) {
            settled = true;
            eventSource.close();
            currentEventSource = null;
            clearActiveJob();
            reject(new Error(data.error));
          }
        } catch (err) {
          settled = true;
          eventSource.close();
          currentEventSource = null;
          clearActiveJob();
          reject(err);
        }
      };

      eventSource.onerror = () => {
        eventSource.close();
        if (settled) return;

        reconnectAttempts += 1;
        if (reconnectAttempts > maxReconnects) {
          settled = true;
          currentEventSource = null;
          clearActiveJob();
          reject(new Error('Live connection lost after multiple retries. Please try again.'));
          return;
        }

        progressSubtext.textContent = `Connection interrupted. Reconnecting (${reconnectAttempts}/${maxReconnects})…`;
        reconnectTimer = setTimeout(connect, 2000);
      };
    }

    connect();
  });
}

uploadTab.addEventListener('click', () => setSourceMode('upload'));
linkTab.addEventListener('click', () => setSourceMode('link'));
uploadTab.addEventListener('keydown', handleSourceTabKeydown);
linkTab.addEventListener('keydown', handleSourceTabKeydown);
if (autoHighlightInput) {
  autoHighlightInput.addEventListener('change', updateHighlightState);
  updateHighlightState();
}
setSourceMode(sourceMode);

// Framing Presets Setup
const framingInput = document.getElementById('framingPreset');
const presetChips = [...document.querySelectorAll('.preset-chip')];
const previewPresetBadge = document.getElementById('previewPresetBadge');
const phoneFramingLabel = document.getElementById('phoneFramingLabel');
const activeFramingDesc = document.getElementById('activeFramingDesc');
const presetDescriptions = {
  blur: 'Centered action with dynamic blurred bars',
  crop: 'Edge-to-edge full vertical crop focused on center action',
  split: '50/50 split: streamer cam top, full gameplay bottom'
};

const presetBadgeLabels = {
  blur: 'CENTER BLUR',
  crop: 'FULL CROP',
  split: 'SPLIT CAM'
};

presetChips.forEach((chip) => {
  chip.addEventListener('click', () => {
    const preset = chip.dataset.preset;
    if (!preset) return;

    if (framingInput) framingInput.value = preset;

    presetChips.forEach((btn) => {
      const isSelected = btn === chip;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-checked', String(isSelected));
    });

    const label = presetBadgeLabels[preset] || 'CENTER BLUR';
    if (previewPresetBadge) previewPresetBadge.innerHTML = `<i></i> ${label}`;
    if (phoneFramingLabel) phoneFramingLabel.textContent = label;
    if (activeFramingDesc) activeFramingDesc.textContent = presetDescriptions[preset] || '';
  });
});
videoInput.addEventListener('change', () => showFile(videoInput.files[0]));
refreshClipsButton.addEventListener('click', loadRecentClips);
loadRecentClips();

['dragenter', 'dragover'].forEach((eventName) => {
  uploadZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    uploadZone.classList.add('dragging');
  });
});

['dragleave', 'drop'].forEach((eventName) => {
  uploadZone.addEventListener(eventName, (event) => {
    event.preventDefault();
    uploadZone.classList.remove('dragging');
  });
});

uploadZone.addEventListener('drop', (event) => {
  const [file] = event.dataTransfer.files;
  if (!file) return;
  if (!file.type.startsWith('video/')) {
    statusEl.textContent = 'Please choose a video file to continue.';
    statusEl.dataset.error = 'true';
    return;
  }

  const transfer = new DataTransfer();
  transfer.items.add(file);
  videoInput.files = transfer.files;
  showFile(file);
});

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const selectedMode = sourceMode;
  const file = videoInput.files[0];
  const sourceUrl = sourceUrlInput.value.trim();

  if (selectedMode === 'upload' && !file) {
    statusEl.dataset.error = 'true';
    statusEl.textContent = 'Choose a video file or paste a supported link to continue.';
    return;
  }
  if (selectedMode === 'link' && !sourceUrl) {
    statusEl.dataset.error = 'true';
    statusEl.textContent = 'Paste a YouTube, Twitch Clip, or Kick link to continue.';
    sourceUrlInput.focus();
    return;
  }

  const isAutoHighlight = autoHighlightInput ? autoHighlightInput.checked : false;
  const isAudioPunch = audioPunchInput ? audioPunchInput.checked : true;
  let startTimeVal = startTimeInput.value.trim() || '00:00:00';

  if (!isAutoHighlight) {
    if (!/^\d{2}:[0-5]\d:[0-5]\d$/.test(startTimeVal)) {
      statusEl.dataset.error = 'true';
      statusEl.textContent = 'Enter the start time in HH:MM:SS format (e.g. 00:01:30).';
      startTimeInput.focus();
      return;
    }
  } else {
    if (!/^\d{2}:[0-5]\d:[0-5]\d$/.test(startTimeVal)) {
      startTimeVal = '00:00:00';
    }
  }

  const durationVal = Number(durationInput.value);
  if (!Number.isInteger(durationVal) || durationVal < 5 || durationVal > 600) {
    statusEl.dataset.error = 'true';
    statusEl.textContent = 'Clip length must be between 5 and 600 seconds (up to 10 minutes).';
    durationInput.focus();
    return;
  }

  submitBtn.disabled = true;
  uploadTab.disabled = true;
  linkTab.disabled = true;
  if (autoHighlightInput) autoHighlightInput.disabled = true;
  if (audioPunchInput) audioPunchInput.disabled = true;
  buttonLabel.textContent = selectedMode === 'link' ? 'Processing Link…' : 'Uploading & Clipping…';
  resultEl.hidden = true;
  statusEl.removeAttribute('data-error');
  statusEl.textContent = '';

  // Show Live Progress Bar
  progressContainer.hidden = false;
  updateProgressUI({
    stage: 'fetch',
    percent: 0,
    title: selectedMode === 'link' ? 'Connecting to Stream' : 'Uploading Gameplay Footage',
    message: selectedMode === 'link' ? 'Dispatching link to clipper engine…' : 'Starting video upload…'
  });

  try {
    let jobId;

    const framingVal = framingInput ? framingInput.value : 'blur';

    if (selectedMode === 'link') {
      const payload = {
        url: sourceUrl,
        startTime: startTimeVal,
        duration: String(durationVal),
        autoHighlight: isAutoHighlight,
        audioPunch: isAudioPunch,
        framing: framingVal
      };

      const res = await fetch('/api/clip-from-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });

      const resData = await res.json();
      if (!res.ok) throw new Error(resData.error || 'Failed to start clipping job.');
      jobId = resData.jobId;
    } else {
      // Upload mode: use XMLHttpRequest to stream upload progress accurately
      const formData = new FormData();
      formData.append('video', file);
      formData.append('startTime', startTimeVal);
      formData.append('duration', String(durationVal));
      formData.append('autoHighlight', isAutoHighlight);
      formData.append('audioPunch', isAudioPunch);
      formData.append('framing', framingVal);

      jobId = await new Promise((resolveUpload, rejectUpload) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', '/api/clip');

        xhr.upload.onprogress = (evt) => {
          if (evt.lengthComputable) {
            const uploadPct = Math.round((evt.loaded / evt.total) * 35);
            const mbLoaded = (evt.loaded / (1024 * 1024)).toFixed(1);
            const mbTotal = (evt.total / (1024 * 1024)).toFixed(1);
            updateProgressUI({
              stage: 'fetch',
              percent: uploadPct,
              title: 'Uploading Gameplay Footage',
              message: `Uploading video (${mbLoaded} MB / ${mbTotal} MB)…`
            });
          }
        };

        xhr.onload = () => {
          try {
            const json = JSON.parse(xhr.responseText);
            if (xhr.status >= 200 && xhr.status < 300 && json.jobId) {
              resolveUpload(json.jobId);
            } else {
              rejectUpload(new Error(json.error || `Upload failed with status ${xhr.status}`));
            }
          } catch (e) {
            rejectUpload(new Error('Invalid server response during upload.'));
          }
        };

        xhr.onerror = () => rejectUpload(new Error('Network error occurred during video upload.'));
        xhr.send(formData);
      });
    }

    // Persist active job for refresh/network recovery and follow multi-stage progress via SSE
    saveActiveJob({ jobId, mode: selectedMode, autoHighlight: isAutoHighlight });
    const result = await trackJobProgress(jobId);

    if (result.sourceDeleted !== true) {
      throw new Error('The server could not confirm deletion of the source video.');
    }

    const highlightNote = isAutoHighlight && result.usedStartTime
      ? ` (AI moment detected at ${result.usedStartTime})`
      : '';

    statusEl.textContent = selectedMode === 'link'
      ? `Done! Your vertical clip${highlightNote} is ready, and temporary download files were deleted.`
      : `Done! Your vertical clip${highlightNote} is ready, and the uploaded original was deleted.`;

    previewVideo.src = result.clipUrl;
    downloadLink.href = result.clipUrl;
    resultEl.hidden = false;
    loadRecentClips();
  } catch (err) {
    progressContainer.hidden = true;
    statusEl.dataset.error = 'true';
    statusEl.textContent = `Error: ${err.message}`;
  } finally {
    clearActiveJob();
    submitBtn.disabled = false;
    uploadTab.disabled = false;
    linkTab.disabled = false;
    if (autoHighlightInput) {
      autoHighlightInput.disabled = false;
      updateHighlightState();
    }
    if (audioPunchInput) {
      audioPunchInput.disabled = false;
    }
    buttonLabel.textContent = 'Create my clip';
  }
});

// Auto-recover active job after page refresh or temporary disconnect
async function resumeActiveJob() {
  let saved;
  try {
    const raw = localStorage.getItem(ACTIVE_JOB_STORAGE_KEY);
    if (!raw) return;
    saved = JSON.parse(raw);
  } catch {
    return;
  }

  if (!saved || !saved.jobId) {
    clearActiveJob();
    return;
  }

  // Verify job still exists before locking UI
  try {
    const probe = await fetch(`/api/jobs/${encodeURIComponent(saved.jobId)}/progress`, {
      headers: { Accept: 'text/event-stream' }
    });
    if (probe.status === 404) {
      clearActiveJob();
      return;
    }
    probe.body?.cancel?.().catch(() => {});
  } catch {
    // Network might still be recovering; let trackJobProgress handle retries
  }

  submitBtn.disabled = true;
  uploadTab.disabled = true;
  linkTab.disabled = true;
  if (autoHighlightInput) autoHighlightInput.disabled = true;
  if (audioPunchInput) audioPunchInput.disabled = true;
  buttonLabel.textContent = 'Processing clip…';
  progressContainer.hidden = false;
  resultEl.hidden = true;
  statusEl.textContent = '';

  try {
    const result = await trackJobProgress(saved.jobId);
    const highlightNote = saved.autoHighlight && result.usedStartTime
      ? ` (AI moment detected at ${result.usedStartTime})`
      : '';

    statusEl.textContent = saved.mode === 'link'
      ? `Done! Your vertical clip${highlightNote} is ready, and temporary download files were deleted.`
      : `Done! Your vertical clip${highlightNote} is ready, and the uploaded original was deleted.`;

    previewVideo.src = result.clipUrl;
    downloadLink.href = result.clipUrl;
    resultEl.hidden = false;
    loadRecentClips();
  } catch (err) {
    progressContainer.hidden = true;
    statusEl.dataset.error = 'true';
    statusEl.textContent = `Error: ${err.message}`;
  } finally {
    clearActiveJob();
    submitBtn.disabled = false;
    uploadTab.disabled = false;
    linkTab.disabled = false;
    if (autoHighlightInput) {
      autoHighlightInput.disabled = false;
      updateHighlightState();
    }
    if (audioPunchInput) {
      audioPunchInput.disabled = false;
    }
    buttonLabel.textContent = 'Create my clip';
  }
}

resumeActiveJob();
