# ViceClip — GTA 6 Clip Studio 🎬

> Convert widescreen (16:9) gameplay into high-impact, feed-ready (9:16) vertical shorts for TikTok, YouTube Shorts, and Instagram Reels with an automated AI Hype Finder.

---

## 🚀 Key Features

* **AI Hype Finder (Sliding-Window RMS Audio Scan)**: Automatically locates the most intense, exciting action sequence based on continuous audio energy rather than guessing timestamps.
* **Smart Audio-First Link Slicing**: When pasting links from YouTube, Twitch, or Kick, the server downloads only a tiny audio file for analysis, then pulls *only* the chosen HD seconds slice.
* **Extended Duration (Up to 10 Minutes)**: Supports clip lengths between **5 seconds and 600 seconds (10 minutes)**.
* **4x Faster Background Blur**: Fast FFmpeg downscale-blur pipeline reduces render times significantly for long 5–10 minute clips.
* **Infinite Socket Timeout**: `server.requestTimeout = 0` prevents Node.js from terminating active connections during long renders.
* **Privacy & Auto-Cleanup**: Source footage and temporary audio files are purged automatically after processing.

---

## 📐 Architecture & Pipeline Flow

```mermaid
flowchart TD
    A["User submits Form\n(File or URL + Duration + AutoHighlight)"] --> B{Input Source}
    
    %% URL Path
    B -->|Paste Link| C["Validate HTTPS & Platform\n(YouTube / Twitch / Kick)"]
    C --> D{Auto-Highlight?}
    D -->|True| E["Audio-First Fetch\nyt-dlp: worstaudio (~5-30MB)"]
    E --> F["AI Hype Finder\nFFmpeg RMS Audio Scan (8 kHz)"]
    F --> G["Calculate Peak Action Window\nSliding-Window: O(N)"]
    G --> H["Precision HD Slice\nyt-dlp: --download-sections *start-end"]
    D -->|False| H2["Precision HD Slice\nyt-dlp: --download-sections *start-end\n(User Timestamp)"]
    
    %% File Path
    B -->|Upload File| I["Multer saves file\nto /uploads (UUID)"]
    I --> J{Auto-Highlight?}
    J -->|True| K["AI Hype Finder\nFFmpeg RMS Audio Scan (8 kHz)"]
    K --> L["Calculate Peak Action Window\nSliding-Window: O(N)"]
    J -->|False| M["Use User's Timestamp"]
    
    %% Render
    H --> N["FFmpeg 9:16 Vertical Filter Pipeline"]
    H2 --> N
    L --> N
    M --> N
    
    N --> O["Fast Boxblur (270x480 -> 1080x1920) + Sharp Centered Gameplay"]
    O --> P["Save MP4 to /outputs/clip-<uuid>.mp4"]
    P --> Q["Delete Source Video & Audio from /uploads/"]
    Q --> R["Return JSON: { clipUrl, usedStartTime, sourceDeleted: true }"]
    R --> S["Frontend: Preview Video + Download Button + Gallery Refresh"]
```

---

## 🔍 In-Depth Processing Steps

### 1. Ingestion & Validation
* **URL Links**: Validated against supported hosts (YouTube, Twitch, Kick) and strictly required to use HTTPS without embedded credentials or non-standard ports.
* **File Uploads**: Handled via `multer.diskStorage` into the `/uploads/` directory with a secure UUID filename. Enforces a 500 MB file limit.
* **Clip Settings**: Requires a duration between `5` and `600` seconds and a valid `HH:MM:SS` start time format.

### 2. Sliding-Window AI Hype Finder (`findBestMomentTimestamp`)
When `autoHighlight` is enabled:
1. **Audio Resampling**: FFmpeg downsamples the audio to mono 8 kHz and runs the `astats` filter:
   ```bash
   ffmpeg -i <audio_file> -vn -af "aresample=8000,asetnsamples=8000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level" -f null -
   ```
2. **Energy Conversion**: Extracts the RMS level per second and converts decibels to linear energy:
   $$\text{Energy} = 10^{\frac{\text{RMS}}{20}}$$
3. **Sliding-Window Optimization**: Rolls a window of size $W = \text{durationSec}$ over the timeline to compute the continuous time slice with the highest cumulative energy in $O(N)$ time.
4. **Result**: Produces an optimal starting timestamp (e.g. `00:03:42`), and the temporary audio file is removed.

### 3. Precision HD Slicing
For URL downloads, instead of downloading an entire multi-gigabyte video:
* `yt-dlp` uses the `--download-sections` flag:
  ```bash
  yt-dlp --download-sections "*00:03:42-00:04:12" --format "bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/best" <URL>
  ```
* This fetches **only the selected seconds**, saving massive bandwidth and time.

### 4. 9:16 Vertical Filter Chain (`processClipToVertical`)
Converts standard 16:9 widescreen gameplay into a 9:16 vertical short using an optimized FFmpeg filter:
```
[0:v]split=2[bg][fg];
[bg]scale=270:480:force_original_aspect_ratio=increase,crop=270:480,boxblur=8:2,scale=1080:1920[bg_blur];
[fg]scale=1080:-2[fg_scaled];
[bg_blur][fg_scaled]overlay=(W-w)/2:(H-h)/2
```
* **4x Faster Boxblur**: Instead of applying heavy Gaussian/box blur directly to a 1080x1920 image (which can cause 5–10 minute renders to crawl), FFmpeg downscales the background to `270x480`, blurs it cheaply, and scales it back up.
* **Sharp Overlay**: The foreground horizontal video is scaled to 1080px wide and centered vertically over the blurred canvas.
* **Encoding**: Encoded with `libx264` (`-preset veryfast`, `-crf 23`), AAC audio, and `-movflags +faststart` for instant web streaming.

---

## ⏱️ Video Limits & Specifications

| Parameter | Limit | Details |
| :--- | :--- | :--- |
| **Max Clip Duration** | **600 seconds (10 minutes)** | Configured via `MAX_CLIP_DURATION = 600`. The frontend input allows `5` to `600` seconds. |
| **Min Clip Duration** | **5 seconds** | Configured via `MIN_CLIP_DURATION = 5`. |
| **Max Upload File Size** | **500 MB** | Enforced by Multer and `MAX_SOURCE_SIZE`. |
| **Source Video Length (URL)** | **Virtually Unlimited (4+ hours)** | See explanation below regarding long footage. |

### Can you send a YouTube link with 4 hours of footage?
**Yes!**
* **Without Auto-Highlight (Manual Start Time)**:
  Because `yt-dlp` uses `--download-sections *start-end`, **it does not download the 4-hour video**. It directly seeks and downloads *only* your requested seconds slice (e.g. 60 seconds). A 4-hour stream or VOD downloads in seconds.
* **With Auto-Highlight (AI Hype Finder)**:
  `yt-dlp` downloads only the lowest-quality audio stream (`worstaudio/bestaudio`) to scan. For a 4-hour video, this audio track is roughly 80–120 MB and finishes within the 5-minute audio download timeout. FFmpeg then scans the audio track at ~150x real-time speed (~1.5 minutes) to pinpoint the peak moment.

---

## 📁 Storage Lifecycle & Cleanup

### Why were audio/part files seen in the `/uploads/` folder?
When testing or running the clipper, temporary files like `audio-xxxx.mp4`, `audio-xxxx.mp4.part`, or `.ytdl` may remain in `/uploads/` under two specific scenarios:
1. **Interrupted Processes**: If the server is stopped (`Ctrl+C`), restarted, or if a user cancels the download halfway through, Node.js terminates before the cleanup `catch` block can run.
2. **Partial Downloads**: When `yt-dlp` is killed on timeout or error, it leaves behind `.part` and `.ytdl` files on the filesystem.

### How this is handled:
* **Per-Request Cleanup**: Normal operation calls `removeDownloadedFiles(audioPrefix)` and `removeDownloadedFiles(videoPrefix)` as soon as each stage concludes.
* **Startup Sweep**: On server initialization, the server automatically sweeps `/uploads/` and deletes any stale `.mp4`, `.part`, or `.ytdl` files left over from prior interrupted runs.

---

## 🛠️ API Reference

### 1. `POST /api/clip`
Multipart form upload for local video files.
* **Body (FormData)**:
  * `video`: Binary video file (MP4, MOV, WebM).
  * `startTime`: `HH:MM:SS` (e.g., `00:00:00`).
  * `duration`: Number in seconds (5–600).
  * `autoHighlight`: `"true"` or `"false"`.

### 2. `POST /api/clip-from-url`
JSON endpoint for video URLs.
* **Body (JSON)**:
  ```json
  {
    "url": "https://www.youtube.com/watch?v=xxxx",
    "startTime": "00:00:00",
    "duration": "30",
    "autoHighlight": true
  }
  ```

### 3. `GET /api/clips`
Lists all generated clips currently stored in the `/outputs/` directory.

---

## 💻 Local Setup & Prerequisites

1. **System Tools**: Ensure `ffmpeg` and `yt-dlp` are installed and available in your system `PATH`:
   ```powershell
   ffmpeg -version
   yt-dlp --version
   ```
2. **Install Dependencies**:
   ```bash
   npm install
   ```
3. **Start Server**:
   ```bash
   node server.js
   ```
4. **Open in Browser**: Navigate to `http://localhost:3000`.

