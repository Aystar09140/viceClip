const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { spawn } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;
const MAX_SOURCE_SIZE = 500 * 1024 * 1024;
const MIN_CLIP_DURATION = 5;
const MAX_CLIP_DURATION = 600; // Up to 10 minutes
const YT_DLP_PATH = process.env.YT_DLP_PATH || 'yt-dlp';

// Facecam presets and dimensions for Split Cam framing
const HIDE_CAM_IN_GAME = true;
const TOP_H = 720;
const BOTTOM_H = 1200;

const CAM_REGIONS = {
  tl: { x: 0, y: 0.40, w: 0.23, h: 0.25 }, // Default for current test streamer
  tr: { x: 0.68, y: 0, w: 0.32, h: 0.38 },
  bl: { x: 0, y: 0.62, w: 0.32, h: 0.38 },
  br: { x: 0.68, y: 0.62, w: 0.32, h: 0.38 }
};

// Ensure folders exist
const UPLOAD_DIR = path.join(__dirname, 'uploads');
const OUTPUT_DIR = path.join(__dirname, 'outputs');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });

// Sweep leftover temporary files from prior interrupted runs on startup
try {
  for (const file of fs.readdirSync(UPLOAD_DIR)) {
    fs.unlinkSync(path.join(UPLOAD_DIR, file));
  }
} catch (e) {
  console.warn('Could not clear stale uploads on startup:', e.message);
}

// Serve frontend & processed clips
app.use(express.static('public'));
app.use('/outputs', express.static(OUTPUT_DIR));
app.use(express.json({ limit: '10kb' }));

// Health check for container platforms (Railway / Render / Fly.io)
app.get('/health', (req, res) => {
  res.status(200).json({ ok: true });
});

// In-Memory Job Management for Live Progress & Multi-Stage Status
const MAX_CONCURRENT_RENDERS = 2;
const DOWNLOAD_TIMEOUT_MS = 3 * 60 * 1000;
const RENDER_TIMEOUT_MS = 5 * 60 * 1000;

const jobs = new Map();
let activeRenders = 0;
const renderQueue = [];

function killProcessTree(pid) {
  if (!pid) return Promise.resolve();
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true });
      killer.on('close', () => resolve());
      killer.on('error', () => resolve());
    } else {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited
      }
      resolve();
    }
  });
}

function registerJobProcess(job, child) {
  if (!job || !child || !child.pid) return;
  job.pids.add(child.pid);
  const cleanup = () => job.pids.delete(child.pid);
  child.on('close', cleanup);
  child.on('error', cleanup);
  if (job.cancelled) {
    killProcessTree(child.pid);
  }
}

function updateQueuePositions() {
  renderQueue.forEach((entry, index) => {
    if (!entry.job.cancelled) {
      updateJob(entry.job.id, {
        stage: 'render',
        title: 'Queued for Render',
        message: `Position #${index + 1} in render queue (waiting for active clip to finish)…`
      });
    }
  });
}

function acquireRenderSlot(job) {
  if (job.cancelled) {
    return Promise.reject(new Error('Job cancelled by user.'));
  }
  if (activeRenders < MAX_CONCURRENT_RENDERS) {
    activeRenders += 1;
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const entry = { job, resolve, reject };
    renderQueue.push(entry);
    updateQueuePositions();
  });
}

function releaseRenderSlot() {
  activeRenders = Math.max(0, activeRenders - 1);
  while (renderQueue.length > 0 && activeRenders < MAX_CONCURRENT_RENDERS) {
    const next = renderQueue.shift();
    if (next.job.cancelled) {
      next.reject(new Error('Job cancelled by user.'));
      continue;
    }
    activeRenders += 1;
    updateQueuePositions();
    next.resolve();
    break;
  }
}

function createJob(type) {
  const jobId = crypto.randomUUID();
  const job = {
    id: jobId,
    type,
    stage: 'fetch', // 'fetch' | 'scan' | 'render' | 'done' | 'error'
    percent: 0,
    title: 'Initializing',
    message: 'Starting job…',
    result: null,
    error: null,
    done: false,
    cancelled: false,
    pids: new Set(),
    tempPrefixes: new Set(),
    tempFiles: new Set(),
    clients: new Set(),
    createdAt: Date.now()
  };
  jobs.set(jobId, job);
  return job;
}

async function cancelJob(jobId) {
  const job = jobs.get(jobId);
  if (!job || job.done || job.error || job.cancelled) return job || null;

  job.cancelled = true;
  const pidsToKill = [...job.pids];
  await Promise.all(pidsToKill.map((pid) => killProcessTree(pid)));

  for (let i = renderQueue.length - 1; i >= 0; i -= 1) {
    if (renderQueue[i].job.id === jobId) {
      const [removed] = renderQueue.splice(i, 1);
      removed.reject(new Error('Job cancelled by user.'));
    }
  }
  updateQueuePositions();

  updateJob(jobId, {
    stage: 'error',
    percent: 0,
    title: 'Cancelled',
    message: 'Clip generation cancelled by user.',
    error: 'Job cancelled by user.'
  });

  // Give Windows a brief moment to release file handles after taskkill
  setTimeout(async () => {
    for (const prefix of job.tempPrefixes) {
      await removeDownloadedFiles(prefix).catch(() => {});
    }
    for (const filePath of job.tempFiles) {
      await removeFile(filePath).catch(() => {});
    }
  }, 400);

  return job;
}

function updateJob(jobId, update) {
  const job = jobs.get(jobId);
  if (!job) return;
  Object.assign(job, update);

  const payload = JSON.stringify({
    jobId: job.id,
    stage: job.stage,
    percent: Math.min(100, Math.max(0, Math.round(job.percent))),
    title: job.title || 'Processing Gameplay',
    message: job.message || '',
    result: job.result,
    error: job.error,
    done: job.done
  });

  for (const client of job.clients) {
    client.write(`data: ${payload}\n\n`);
  }

  if (job.done || job.error) {
    for (const client of job.clients) {
      client.end();
    }
    job.clients.clear();
    // Auto-clean from memory after 10 minutes
    setTimeout(() => jobs.delete(jobId), 10 * 60 * 1000);
  }
}

// SSE Endpoint for Live Progress Stream
app.get('/api/jobs/:jobId/progress', (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();

  const payload = JSON.stringify({
    jobId: job.id,
    stage: job.stage,
    percent: Math.min(100, Math.max(0, Math.round(job.percent))),
    title: job.title || 'Processing Gameplay',
    message: job.message || '',
    result: job.result,
    error: job.error,
    done: job.done
  });
  res.write(`data: ${payload}\n\n`);

  if (job.done || job.error) {
    res.end();
    return;
  }

  job.clients.add(res);

  const heartbeat = setInterval(() => {
    if (res.writableEnded || job.done || job.error) {
      clearInterval(heartbeat);
      return;
    }
    res.write(': keepalive\n\n');
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    job.clients.delete(res);
  });
});

// Cancel an active job and terminate its process tree
app.post('/api/jobs/:jobId/cancel', async (req, res) => {
  const { jobId } = req.params;
  const job = await cancelJob(jobId);
  if (!job) {
    return res.status(404).json({ error: 'Job not found.' });
  }
  return res.json({ cancelled: true, jobId: job.id });
});

// List recent clips
app.get('/api/clips', async (req, res) => {
  try {
    const filenames = await fs.promises.readdir(OUTPUT_DIR);
    const clips = await Promise.all(
      filenames
        .filter((filename) => /^clip-(?:(blur|crop|split)-)?[\da-f-]+\.mp4$/i.test(filename))
        .map(async (filename) => {
          const match = filename.match(/^clip-(?:(blur|crop|split)-)?[\da-f-]+\.mp4$/i);
          const framing = (match && match[1]) ? match[1] : 'blur';
          const stats = await fs.promises.stat(path.join(OUTPUT_DIR, filename));
          return {
            filename,
            clipUrl: `/outputs/${filename}`,
            createdAt: stats.mtime.toISOString(),
            size: stats.size,
            framing
          };
        })
    );

    clips.sort((first, second) => Date.parse(second.createdAt) - Date.parse(first.createdAt));
    res.json({ clips });
  } catch (err) {
    console.error('Failed to load recent clips:', err);
    res.status(500).json({ error: 'Could not load recent clips.' });
  }
});

// Delete a clip
app.delete('/api/clips/:filename', async (req, res) => {
  const { filename } = req.params;
  if (!/^clip-(?:(blur|crop|split)-)?[\da-f-]+\.mp4$/i.test(filename)) {
    return res.status(400).json({ error: 'Invalid clip filename.' });
  }

  const filePath = path.join(OUTPUT_DIR, filename);
  try {
    await fs.promises.unlink(filePath);
    res.json({ success: true, deleted: filename });
  } catch (err) {
    if (err.code === 'ENOENT') {
      return res.status(404).json({ error: 'Clip not found.' });
    }
    console.error('Failed to delete clip:', err);
    res.status(500).json({ error: 'Could not delete clip.' });
  }
});

// Configure Multer for safe file uploads
const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.mp4';
    cb(null, `${crypto.randomUUID()}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_SOURCE_SIZE }
});

function validateSourceUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) {
    throw new Error('Paste a valid video link that is under 2,048 characters.');
  }

  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Enter a valid YouTube, Twitch Clip, or Kick link.');
  }

  if (url.protocol !== 'https:' || url.username || url.password || url.port) {
    throw new Error('Use a secure HTTPS link without sign-in details or a custom port.');
  }

  const host = url.hostname.toLowerCase();
  const youtubeHosts = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);
  const twitchHosts = new Set(['twitch.tv', 'www.twitch.tv', 'm.twitch.tv', 'clips.twitch.tv']);
  const kickHosts = new Set(['kick.com', 'www.kick.com']);
  const youtubeVideoPath = /^\/(?:watch|shorts\/[^/]+|live\/[^/]+|embed\/[^/]+|v\/[^/]+)\/?$/i.test(url.pathname);
  const twitchClipPath = host === 'clips.twitch.tv'
    ? /^\/[^/]+\/?$/i.test(url.pathname)
    : /^\/(?:[^/]+\/)?clip\/[^/]+\/?$/i.test(url.pathname);
  const kickClipPath = /^\/[^/]+\/clips\/[^/]+\/?$/i.test(url.pathname);

  if (youtubeHosts.has(host) && (youtubeVideoPath || (host === 'youtu.be' && /^\/[^/]+\/?$/.test(url.pathname)))) {
    if (host === 'youtube.com' || host === 'www.youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
      if (url.pathname === '/watch' && !url.searchParams.get('v')) {
        throw new Error('That YouTube link does not include a video.');
      }
    }
    return url.toString();
  }

  if (twitchHosts.has(host) && twitchClipPath) return url.toString();
  if (kickHosts.has(host) && kickClipPath) return url.toString();

  throw new Error('Use a YouTube video, Twitch Clip, or Kick Clip link.');
}

function getEndTime(startTime, durationSec) {
  const [h, m, s] = startTime.split(':').map(Number);
  const endTotal = (h * 3600) + (m * 60) + s + Number(durationSec);
  const eh = String(Math.floor(endTotal / 3600)).padStart(2, '0');
  const em = String(Math.floor((endTotal % 3600) / 60)).padStart(2, '0');
  const es = String(endTotal % 60).padStart(2, '0');
  return `${eh}:${em}:${es}`;
}

// Step 1 (Audio-First): Download only the tiny audio track for hype scanning
function downloadAudioOnly(url, filenamePrefix, job) {
  const outputTemplate = path.join(UPLOAD_DIR, `${filenamePrefix}.%(ext)s`);
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--socket-timeout', '15',
    '--retries', '5',
    '--fragment-retries', '5',
    '--format', 'worstaudio/bestaudio',
    '--output', outputTemplate,
    url
  ];

  return new Promise((resolve, reject) => {
    if (job?.cancelled) {
      reject(new Error('Job cancelled by user.'));
      return;
    }

    const downloader = spawn(YT_DLP_PATH, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    registerJobProcess(job, downloader);

    let stderr = '';
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      killProcessTree(downloader.pid);
    }, DOWNLOAD_TIMEOUT_MS);

    downloader.stderr.on('data', (data) => {
      stderr = `${stderr}${data}`.slice(-4000);
    });

    downloader.on('error', (err) => {
      clearTimeout(timeout);
      if (err.code === 'ENOENT') {
        reject(new Error('yt-dlp was not found. Install it or set the YT_DLP_PATH environment variable.'));
        return;
      }
      reject(err);
    });

    downloader.on('close', async (code) => {
      clearTimeout(timeout);
      if (job?.cancelled) {
        reject(new Error('Job cancelled by user.'));
        return;
      }
      if (timedOut) {
        reject(new Error('Audio stream download timed out. Please check your network and try again.'));
        return;
      }
      if (code !== 0) {
        reject(new Error(stderr.trim().split(/\r?\n/).pop() || 'Could not download audio for scanning.'));
        return;
      }

      try {
        const filenames = await fs.promises.readdir(UPLOAD_DIR);
        const match = filenames.find((filename) => filename.startsWith(`${filenamePrefix}.`));
        if (!match) throw new Error('Audio scan file was not created.');
        resolve(path.join(UPLOAD_DIR, match));
      } catch (err) {
        reject(err);
      }
    });
  });
}

// Step 2 (AI Hype Scan): Sliding-window audio scan to find the best stretch of action
function findBestMomentTimestamp(mediaPath, durationSec, job) {
  return new Promise((resolve) => {
    if (job?.cancelled) {
      resolve('00:00:00');
      return;
    }

    const args = [
      '-i', mediaPath,
      '-vn',
      '-af', 'aresample=8000,asetnsamples=8000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level',
      '-f', 'null',
      '-'
    ];

    const ffmpeg = spawn('ffmpeg', args, { windowsHide: true });
    registerJobProcess(job, ffmpeg);
    let output = '';

    ffmpeg.stderr.on('data', (data) => {
      output += data.toString();
    });

    ffmpeg.on('close', () => {
      const energyPerSecond = [];
      for (const line of output.split('\n')) {
        const rmsMatch = line.match(/RMS_level=([-\d.]+)/);
        if (rmsMatch) {
          const rms = parseFloat(rmsMatch[1]);
          const energy = isNaN(rms) ? 0 : Math.pow(10, rms / 20);
          energyPerSecond.push(energy);
        }
      }

      const winSize = Math.max(1, Number(durationSec) || 30);
      if (energyPerSecond.length <= winSize) {
        return resolve('00:00:00');
      }

      let currentSum = 0;
      for (let i = 0; i < winSize; i++) currentSum += energyPerSecond[i];

      let bestSum = currentSum;
      let bestStartSec = 0;

      for (let i = winSize; i < energyPerSecond.length; i++) {
        currentSum += energyPerSecond[i] - energyPerSecond[i - winSize];
        if (currentSum > bestSum) {
          bestSum = currentSum;
          bestStartSec = i - winSize + 1;
        }
      }

      const h = String(Math.floor(bestStartSec / 3600)).padStart(2, '0');
      const m = String(Math.floor((bestStartSec % 3600) / 60)).padStart(2, '0');
      const s = String(bestStartSec % 60).padStart(2, '0');

      const bestTimestamp = `${h}:${m}:${s}`;
      console.log(`🔥 AI picked best ${winSize}s window starting at: ${bestTimestamp}`);
      resolve(bestTimestamp);
    });

    ffmpeg.on('error', () => resolve('00:00:00'));
  });
}

// Step 3 (HD-Second): Download ONLY the selected seconds slice in HD
function downloadSourceVideo(url, filenamePrefix, startTime, duration, job) {
  const outputTemplate = path.join(UPLOAD_DIR, `${filenamePrefix}.%(ext)s`);
  const endTime = getEndTime(startTime, duration);
  const args = [
    '--no-playlist',
    '--no-warnings',
    '--no-progress',
    '--no-write-subs',
    '--no-write-thumbnail',
    '--no-write-info-json',
    '--socket-timeout', '15',
    '--retries', '5',
    '--fragment-retries', '5',
    '--max-filesize', `${MAX_SOURCE_SIZE}`,
    '--download-sections', `*${startTime}-${endTime}`,
    '--format', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/best',
    '--merge-output-format', 'mp4',
    '--output', outputTemplate,
    url
  ];

  return new Promise((resolve, reject) => {
    if (job?.cancelled) {
      reject(new Error('Job cancelled by user.'));
      return;
    }

    const downloader = spawn(YT_DLP_PATH, args, {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe']
    });
    registerJobProcess(job, downloader);

    let stderr = '';
    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      killProcessTree(downloader.pid);
    }, DOWNLOAD_TIMEOUT_MS);

    downloader.stderr.on('data', (data) => {
      stderr = `${stderr}${data}`.slice(-4000);
    });

    downloader.on('error', (err) => {
      clearTimeout(timeout);
      if (err.code === 'ENOENT') {
        reject(new Error('yt-dlp was not found. Install it or set the YT_DLP_PATH environment variable.'));
        return;
      }
      reject(err);
    });

    downloader.on('close', async (code) => {
      clearTimeout(timeout);
      if (job?.cancelled) {
        reject(new Error('Job cancelled by user.'));
        return;
      }
      if (timedOut) {
        reject(new Error('The link download took too long. Try a shorter clip or upload a video file instead.'));
        return;
      }
      if (code !== 0) {
        reject(new Error(stderr.trim().split(/\r?\n/).pop() || 'yt-dlp could not download that link.'));
        return;
      }

      try {
        const filenames = await fs.promises.readdir(UPLOAD_DIR);
        const candidates = filenames.filter((filename) => filename.startsWith(`${filenamePrefix}.`));
        if (candidates.length !== 1) {
          throw new Error('yt-dlp did not produce a single video file.');
        }

        const downloadedPath = path.join(UPLOAD_DIR, candidates[0]);
        const stats = await fs.promises.stat(downloadedPath);
        if (!stats.isFile() || stats.size === 0) throw new Error('The downloaded video is empty.');
        if (stats.size > MAX_SOURCE_SIZE) throw new Error('The downloaded video exceeds the 500 MB limit.');
        resolve(downloadedPath);
      } catch (err) {
        reject(err);
      }
    });
  });
}

async function removeFile(filePath) {
  try {
    await fs.promises.unlink(filePath);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
}

async function removeDownloadedFiles(filenamePrefix) {
  const filenames = await fs.promises.readdir(UPLOAD_DIR);
  await Promise.all(
    filenames
      .filter((filename) => filename.startsWith(`${filenamePrefix}.`))
      .map((filename) => removeFile(path.join(UPLOAD_DIR, filename)))
  );
}

function validateClipSettings(body) {
  const startTime = body.startTime || '00:00:00';
  const duration = Number(body.duration || '30');
  const autoHighlight = body.autoHighlight === true || body.autoHighlight === 'true';
  const audioPunch = body.audioPunch === undefined ? true : (body.audioPunch === true || body.audioPunch === 'true');
  const framing = ['blur', 'crop', 'split'].includes(body.framing) ? body.framing : 'blur';
  const camPos = Object.hasOwn(CAM_REGIONS, body.camPos) ? body.camPos : 'tl';
  let camBox = CAM_REGIONS[camPos] || CAM_REGIONS.tl;
  if (body.camBox && typeof body.camBox === 'object') {
    camBox = {
      x: Math.max(0, Math.min(0.95, Number(body.camBox.x) || 0)),
      y: Math.max(0, Math.min(0.95, Number(body.camBox.y) || 0)),
      w: Math.max(0.05, Math.min(1, Number(body.camBox.w) || 0.23)),
      h: Math.max(0.05, Math.min(1, Number(body.camBox.h) || 0.25))
    };
  }

  if (!/^\d{2}:[0-5]\d:[0-5]\d$/.test(startTime)) {
    throw new Error('Enter the start time in HH:MM:SS format.');
  }
  if (!Number.isInteger(duration) || duration < MIN_CLIP_DURATION || duration > MAX_CLIP_DURATION) {
    throw new Error(`Clip length must be between ${MIN_CLIP_DURATION} and ${MAX_CLIP_DURATION} seconds.`);
  }

  return { startTime, duration: String(duration), autoHighlight, audioPunch, framing, camPos, camBox };
}

function getVideoDimensions(inputPath) {
  return new Promise((resolve) => {
    const ffprobe = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=s=x:p=0',
      inputPath
    ], { windowsHide: true });

    let out = '';
    ffprobe.stdout.on('data', (d) => { out += d.toString(); });
    ffprobe.on('close', (code) => {
      if (code === 0) {
        const match = out.trim().match(/^(\d+)x(\d+)/);
        if (match) {
          resolve({ width: parseInt(match[1], 10), height: parseInt(match[2], 10) });
          return;
        }
      }
      resolve({ width: 1920, height: 1080 });
    });
    ffprobe.on('error', () => resolve({ width: 1920, height: 1080 }));
  });
}

// Helper: Run FFmpeg to compose vertical video with dynamic framing presets, audio punch & live progress
async function processClipToVertical(inputPath, outputPath, startTime = '00:00:00', duration = '30', onProgress, audioPunch = true, framing = 'blur', camPos = 'tl', job = null, camBox = null) {
  let filterComplex;

  if (framing === 'crop') {
    // Full Bleed Fill: Scale & crop center action to 1080x1920 edge-to-edge
    filterComplex = '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920[v_out]';
  } else if (framing === 'split') {
    // Split Cam: Top 720px for facecam, bottom 1200px for gameplay with HUD preserved and cam hidden
    const c = (camBox && typeof camBox === 'object') ? camBox : (CAM_REGIONS[camPos] || CAM_REGIONS.tl);
    const camCrop = `crop=iw*${c.w}:ih*${c.h}:iw*${c.x}:ih*${c.y},scale=1080:${TOP_H}:force_original_aspect_ratio=increase:flags=lanczos,crop=1080:${TOP_H}[cam_top]`;

    if (HIDE_CAM_IN_GAME) {
      const { width: srcW, height: srcH } = await getVideoDimensions(inputPath);
      const padX = 0.015, padY = 0.015;
      const rawX = Math.max(0, Math.min(1, c.x - padX));
      const rawY = Math.max(0, Math.min(1, c.y - padY));
      const rawR = Math.max(0, Math.min(1, c.x + c.w + padX));
      const rawB = Math.max(0, Math.min(1, c.y + c.h + padY));

      const PX = Math.floor((rawX * srcW) / 2) * 2;
      const PY = Math.floor((rawY * srcH) / 2) * 2;
      let PW = Math.floor(((rawR - rawX) * srcW) / 2) * 2;
      let PH = Math.floor(((rawB - rawY) * srcH) / 2) * 2;

      if (PX + PW > srcW) PW = srcW - PX;
      if (PY + PH > srcH) PH = srcH - PY;
      PW = Math.max(2, Math.floor(PW / 2) * 2);
      PH = Math.max(2, Math.floor(PH / 2) * 2);

      // Replace facecam area on gameplay with dark glassmorphic VICE CLIP badge
      const fontSize = Math.max(16, Math.round(PH * 0.16));
      const badgeFilter = [
        `drawbox=x=${PX}:y=${PY}:w=${PW}:h=${PH}:color=black@0.85:t=fill`,
        `drawbox=x=${PX}:y=${PY}:w=${PW}:h=${PH}:color=0x22C55E@0.5:t=2`,
        `drawtext=text='VICE CLIP':fontcolor=white:fontsize=${fontSize}:x=${PX}+((${PW}-text_w)/2):y=${PY}+((${PH}-text_h)/2):shadowcolor=black@0.8:shadowx=2:shadowy=2`
      ].join(',');

      filterComplex = [
        '[0:v]split=2[cam_src][game_src]',
        `[cam_src]${camCrop}`,
        `[game_src]${badgeFilter}[game_clean]`,
        '[game_clean]split=2[gbg_in][gfg_in]',
        `[gbg_in]scale=270:300:force_original_aspect_ratio=increase,crop=270:300,boxblur=8:2,scale=1080:${BOTTOM_H}[gbg]`,
        `[gfg_in]scale=1080:${BOTTOM_H}:force_original_aspect_ratio=decrease:force_divisible_by=2[gfg]`,
        '[gbg][gfg]overlay=(W-w)/2:(H-h)/2[game_bottom]',
        '[cam_top][game_bottom]vstack=inputs=2,format=yuv420p[v_out]'
      ].join(';');
    } else {
      filterComplex = [
        '[0:v]split=3[cam_in][gbg_in][gfg_in]',
        `[cam_in]${camCrop}`,
        `[gbg_in]scale=270:300:force_original_aspect_ratio=increase,crop=270:300,boxblur=8:2,scale=1080:${BOTTOM_H}[gbg]`,
        `[gfg_in]scale=1080:${BOTTOM_H}:force_original_aspect_ratio=decrease:force_divisible_by=2[gfg]`,
        '[gbg][gfg]overlay=(W-w)/2:(H-h)/2[game_bottom]',
        '[cam_top][game_bottom]vstack=inputs=2,format=yuv420p[v_out]'
      ].join(';');
    }
  } else {
    // Center Blur: Centered gameplay with 4x fast blurred gameplay background
    filterComplex = [
      '[0:v]split=2[bg][fg]',
      '[bg]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=8:2,scale=1080:1920[bg_blur]',
      '[fg]scale=1080:1920:force_original_aspect_ratio=decrease:force_divisible_by=2[fg_scaled]',
      '[bg_blur][fg_scaled]overlay=(W-w)/2:(H-h)/2[v_out]'
    ].join(';');
  }

  return new Promise((resolve, reject) => {
    if (job?.cancelled) {
      reject(new Error('Job cancelled by user.'));
      return;
    }

    const args = [
      '-y',
      '-ss', startTime,
      '-t', duration,
      '-i', inputPath,
      '-filter_complex', filterComplex,
      '-map', '[v_out]',
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '23'
    ];

    if (audioPunch) {
      args.push('-af', 'loudnorm=I=-14:LRA=11:TP=-1.5');
    }

    args.push(
      '-map', '0:a?',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      outputPath
    );

    const targetDurationSec = Math.max(1, parseFloat(duration) || 30);
    const ffmpeg = spawn('ffmpeg', args, { windowsHide: true });
    registerJobProcess(job, ffmpeg);

    let timedOut = false;
    const timeout = setTimeout(() => {
      timedOut = true;
      killProcessTree(ffmpeg.pid);
    }, RENDER_TIMEOUT_MS);

    ffmpeg.stderr.on('data', (data) => {
      const text = data.toString();
      const match = text.match(/time=(\d{2}):(\d{2}):(\d{2}\.\d+)/);
      if (match && typeof onProgress === 'function') {
        const hours = parseFloat(match[1]);
        const mins = parseFloat(match[2]);
        const secs = parseFloat(match[3]);
        const currentSec = hours * 3600 + mins * 60 + secs;
        const fraction = Math.min(1, Math.max(0, currentSec / targetDurationSec));
        onProgress(fraction, currentSec, targetDurationSec);
      }
    });

    ffmpeg.on('error', (err) => {
      clearTimeout(timeout);
      reject(err);
    });

    ffmpeg.on('close', (code) => {
      clearTimeout(timeout);
      if (job?.cancelled) {
        reject(new Error('Job cancelled by user.'));
        return;
      }
      if (timedOut) {
        reject(new Error('Video rendering timed out. Try a shorter clip duration.'));
        return;
      }
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg exited with code ${code}`));
    });
  });
}

// API Route 1: Upload & Process Clip (Asynchronous with Live Progress Job)
app.post('/api/clip', upload.single('video'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No video file uploaded.' });
  }

  let settings;
  try {
    settings = validateClipSettings(req.body);
  } catch (err) {
    try {
      await removeFile(req.file.path);
    } catch (cleanupError) {
      console.error('Failed to remove upload after invalid clip settings:', cleanupError);
    }
    return res.status(400).json({ error: err.message });
  }

  const job = createJob('upload');
  job.percent = 35;
  job.stage = settings.autoHighlight ? 'scan' : 'render';
  job.title = settings.autoHighlight ? 'AI Hype Finder' : 'Rendering 9:16 Video';
  job.message = 'Gameplay received. Preparing pipeline…';

  res.json({ jobId: job.id });

  (async () => {
    const uploadedPath = req.file.path;
    const outputFilename = `clip-${settings.framing}-${crypto.randomUUID()}.mp4`;
    const outputPath = path.join(OUTPUT_DIR, outputFilename);
    job.tempFiles.add(uploadedPath);
    job.tempFiles.add(outputPath);

    try {
      let chosenStart = settings.startTime;
      if (settings.autoHighlight) {
        updateJob(job.id, {
          stage: 'scan',
          percent: 38,
          title: 'AI Hype Scan',
          message: 'Analyzing gameplay audio waveform to pinpoint the most exciting moment…'
        });
        chosenStart = await findBestMomentTimestamp(uploadedPath, settings.duration, job);
        if (job.cancelled) return;
        updateJob(job.id, {
          stage: 'scan',
          percent: 50,
          title: 'Moment Identified',
          message: `Best action window found at ${chosenStart}! Starting 9:16 composition…`
        });
      }

      const startStagePct = settings.autoHighlight ? 50 : 35;
      await acquireRenderSlot(job);
      try {
        updateJob(job.id, {
          stage: 'render',
          percent: startStagePct,
          title: 'Rendering 9:16 Vertical Video',
          message: 'Compositing background blur and overlaying centered gameplay…'
        });

        await processClipToVertical(uploadedPath, outputPath, chosenStart, settings.duration, (fraction, curSec, totalSec) => {
          const renderPct = startStagePct + fraction * (95 - startStagePct);
          updateJob(job.id, {
            stage: 'render',
            percent: renderPct,
            title: 'Rendering 9:16 Vertical Video',
            message: `Encoding frame (${Math.round(curSec)}s / ${Math.round(totalSec)}s) at 1080x1920…`
          });
        }, settings.audioPunch, settings.framing, settings.camPos, job, settings.camBox);
      } finally {
        releaseRenderSlot();
      }

      await removeFile(uploadedPath);

      updateJob(job.id, {
        stage: 'done',
        percent: 100,
        title: 'Clip Ready',
        message: 'Vertical video exported successfully. Original file deleted.',
        done: true,
        result: {
          success: true,
          sourceDeleted: true,
          usedStartTime: chosenStart,
          clipUrl: `/outputs/${outputFilename}`
        }
      });
    } catch (err) {
      console.error('Job error (upload):', err);
      try {
        await removeFile(uploadedPath);
        await removeFile(outputPath);
      } catch (cleanupErr) {
        console.warn('Failed to cleanup upload after error:', cleanupErr.message);
      }
      if (!job.cancelled) {
        updateJob(job.id, {
          stage: 'error',
          percent: 0,
          title: 'Render Failed',
          message: err.message || 'Video processing failed.',
          error: err.message || 'Video processing failed.'
        });
      }
    }
  })();
});

// API Route 2: Link -> Audio-First Scan -> HD Slice -> 9:16 Vertical (Asynchronous with Live Progress Job)
app.post('/api/clip-from-url', async (req, res) => {
  let sourceUrl;
  let settings;
  try {
    sourceUrl = validateSourceUrl(req.body?.url);
    settings = validateClipSettings(req.body);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const job = createJob('url');
  job.percent = 10;
  job.stage = 'fetch';
  job.title = 'Fetching Stream';
  job.message = 'Connecting to video source…';

  res.json({ jobId: job.id });

  (async () => {
    const audioPrefix = `audio-${crypto.randomUUID()}`;
    const videoPrefix = `source-${crypto.randomUUID()}`;
    const outputFilename = `clip-${settings.framing}-${crypto.randomUUID()}.mp4`;
    const outputPath = path.join(OUTPUT_DIR, outputFilename);
    job.tempPrefixes.add(audioPrefix);
    job.tempPrefixes.add(videoPrefix);
    job.tempFiles.add(outputPath);

    try {
      let chosenStart = settings.startTime;

      if (settings.autoHighlight) {
        updateJob(job.id, {
          stage: 'fetch',
          percent: 15,
          title: 'Fetching Audio Track',
          message: 'Extracting audio stream for fast waveform hype analysis…'
        });
        const audioPath = await downloadAudioOnly(sourceUrl, audioPrefix, job);
        if (job.cancelled) return;

        updateJob(job.id, {
          stage: 'scan',
          percent: 30,
          title: 'AI Hype Scan',
          message: 'Scanning audio waveform for highest RMS energy and hype peaks…'
        });
        chosenStart = await findBestMomentTimestamp(audioPath, settings.duration, job);
        await removeDownloadedFiles(audioPrefix);
        if (job.cancelled) return;

        updateJob(job.id, {
          stage: 'fetch',
          percent: 45,
          title: 'Downloading HD Slice',
          message: `Selected best moment at ${chosenStart}. Downloading only the ${settings.duration}s slice…`
        });
      } else {
        updateJob(job.id, {
          stage: 'fetch',
          percent: 20,
          title: 'Downloading HD Slice',
          message: `Downloading ${settings.duration}s slice starting at ${chosenStart}…`
        });
      }

      const inputPath = await downloadSourceVideo(sourceUrl, videoPrefix, chosenStart, settings.duration, job);
      if (job.cancelled) return;
      job.tempFiles.add(inputPath);

      const startStagePct = settings.autoHighlight ? 55 : 45;
      await acquireRenderSlot(job);
      try {
        updateJob(job.id, {
          stage: 'render',
          percent: startStagePct,
          title: 'Rendering 9:16 Vertical Video',
          message: 'Applying smart blur background and center overlay…'
        });

        // Pass '00:00:00' because yt-dlp already sliced to chosenStart
        await processClipToVertical(inputPath, outputPath, '00:00:00', settings.duration, (fraction, curSec, totalSec) => {
          const renderPct = startStagePct + fraction * (95 - startStagePct);
          updateJob(job.id, {
            stage: 'render',
            percent: renderPct,
            title: 'Rendering 9:16 Vertical Video',
            message: `Encoding frame (${Math.round(curSec)}s / ${Math.round(totalSec)}s) at 1080x1920…`
          });
        }, settings.audioPunch, settings.framing, settings.camPos, job, settings.camBox);
      } finally {
        releaseRenderSlot();
      }

      await removeFile(inputPath);

      updateJob(job.id, {
        stage: 'done',
        percent: 100,
        title: 'Clip Ready',
        message: 'Vertical video exported successfully. Temporary slice deleted.',
        done: true,
        result: {
          success: true,
          sourceDeleted: true,
          usedStartTime: chosenStart,
          clipUrl: `/outputs/${outputFilename}`
        }
      });
    } catch (err) {
      console.error('Job error (url):', err);
      try {
        await removeDownloadedFiles(audioPrefix);
        await removeDownloadedFiles(videoPrefix);
        await removeFile(outputPath);
      } catch (cleanupErr) {
        console.warn('Failed to cleanup after error:', cleanupErr.message);
      }
      if (!job.cancelled) {
        updateJob(job.id, {
          stage: 'error',
          percent: 0,
          title: 'Download or Processing Failed',
          message: err.message || 'Could not create clip from link.',
          error: err.message || 'Could not create clip from link.'
        });
      }
    }
  })();
});

const server = app.listen(PORT, () => {
  console.log(`🚀 GTA 6 Clipper running at http://localhost:${PORT}`);
});
server.requestTimeout = 0; // Allow long 5-10 min video renders
