/**
 * FFmpeg Microservice for N8N Auto-Poster
 * Assembles images + audio into a portrait MP4 with subtitles and Ken Burns effect.
 *
 * POST /assemble
 * Body: { images: [base64_png x4], audio: base64_mp3, duration: 60, subtitles: [{text, start, end}], title: string }
 * Returns: { video_url: string } (URL to download the assembled video)
 *
 * Deploy on Hetzner CX11 or Railway.
 */

const express = require('express');
const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');
const { v4: uuidv4 } = require('uuid');

const app = express();
app.use(express.json({ limit: '500mb' }));

const TMP_DIR = process.env.TMP_DIR || '/tmp/ffmpeg-service';
const OUTPUT_DIR = process.env.OUTPUT_DIR || '/tmp/ffmpeg-output';
const PORT = process.env.PORT || 3001;
const BASE_URL = process.env.BASE_URL || `http://localhost:${PORT}`;

// Ensure directories exist
[TMP_DIR, OUTPUT_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// Serve output files for download
app.use('/videos', express.static(OUTPUT_DIR));

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Main assembly endpoint
app.post('/assemble', async (req, res) => {
  const jobId = uuidv4();
  const jobDir = path.join(TMP_DIR, jobId);
  fs.mkdirSync(jobDir, { recursive: true });

  try {
    const { images, audio, duration = 60, subtitles = [], title = '' } = req.body;

    if (!images || images.length < 1) {
      return res.status(400).json({ error: 'At least 1 image required' });
    }
    if (!audio) {
      return res.status(400).json({ error: 'Audio (base64 mp3) required' });
    }

    const segmentDuration = Math.floor(duration / images.length);
    const imagePaths = [];

    // Write images to disk
    for (let i = 0; i < images.length; i++) {
      const imgPath = path.join(jobDir, `image_${i}.png`);
      const base64Data = images[i].replace(/^data:image\/\w+;base64,/, '');
      fs.writeFileSync(imgPath, Buffer.from(base64Data, 'base64'));
      imagePaths.push(imgPath);
    }

    // Write audio to disk
    const audioPath = path.join(jobDir, 'audio.mp3');
    const base64Audio = audio.replace(/^data:audio\/\w+;base64,/, '');
    fs.writeFileSync(audioPath, Buffer.from(base64Audio, 'base64'));

    // Generate individual video segments with Ken Burns effect
    const segmentPaths = [];
    for (let i = 0; i < imagePaths.length; i++) {
      const segPath = path.join(jobDir, `segment_${i}.mp4`);
      await generateSegment(imagePaths[i], segPath, segmentDuration, i);
      segmentPaths.push(segPath);
    }

    // Write concat file for FFmpeg
    const concatFile = path.join(jobDir, 'concat.txt');
    const concatContent = segmentPaths.map(p => `file '${p}'`).join('\n');
    fs.writeFileSync(concatFile, concatContent);

    // Concatenated video (no audio yet)
    const concatPath = path.join(jobDir, 'concat.mp4');
    await concatenateSegments(concatFile, concatPath);

    // Build subtitle drawtext filters
    const subtitleFilters = buildSubtitleFilters(subtitles, segmentDuration);

    // Final output: concat + audio + subtitles
    const outputFileName = `video_${jobId}.mp4`;
    const outputPath = path.join(OUTPUT_DIR, outputFileName);
    await assembleFinal(concatPath, audioPath, subtitleFilters, outputPath, duration);

    // Cleanup temp job dir
    fs.rmSync(jobDir, { recursive: true, force: true });

    // Schedule cleanup of output file after 1 hour
    setTimeout(() => {
      try { fs.unlinkSync(outputPath); } catch {}
    }, 3600 * 1000);

    const videoUrl = `${BASE_URL}/videos/${outputFileName}`;
    return res.json({ video_url: videoUrl, job_id: jobId });

  } catch (err) {
    // Cleanup on error
    try { fs.rmSync(jobDir, { recursive: true, force: true }); } catch {}
    console.error(`[${jobId}] Assembly error:`, err.message);
    return res.status(500).json({ error: err.message, job_id: jobId });
  }
});

/**
 * Generate a single video segment from an image with Ken Burns zoom effect.
 */
function generateSegment(imagePath, outputPath, durationSec, index) {
  return new Promise((resolve, reject) => {
    // Alternate zoom direction per segment for visual variety
    const zoomDirections = ['in', 'out', 'in', 'out'];
    const direction = zoomDirections[index % zoomDirections.length];
    const totalFrames = durationSec * 30; // 30fps

    let zoomFilter;
    if (direction === 'in') {
      // Zoom in: 1.0 -> 1.15
      zoomFilter = `zoompan=z='min(zoom+0.0005,1.15)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${totalFrames}:s=1080x1920:fps=30`;
    } else {
      // Zoom out: 1.15 -> 1.0
      zoomFilter = `zoompan=z='if(lte(zoom,1.0),1.15,max(1.001,zoom-0.0005))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${totalFrames}:s=1080x1920:fps=30`;
    }

    ffmpeg(imagePath)
      .inputOptions(['-loop 1'])
      .videoFilters([
        `scale=1080:1920:force_original_aspect_ratio=cover,crop=1080:1920`,
        zoomFilter
      ])
      .outputOptions([
        '-t', String(durationSec),
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-crf', '23',
        '-pix_fmt', 'yuv420p',
        '-r', '30',
        '-an'
      ])
      .output(outputPath)
      .on('end', resolve)
      .on('error', reject)
      .run();
  });
}

/**
 * Concatenate segments using FFmpeg concat demuxer.
 */
function concatenateSegments(concatFile, outputPath) {
  return new Promise((resolve, reject) => {
    ffmpeg()
      .input(concatFile)
      .inputOptions(['-f concat', '-safe 0'])
      .outputOptions([
        '-c:v', 'copy',
        '-an'
      ])
      .output(outputPath)
      .on('end', resolve)
      .on('error', reject)
      .run();
  });
}

/**
 * Build FFmpeg drawtext filter strings for subtitles.
 */
function buildSubtitleFilters(subtitles, segmentDuration) {
  if (!subtitles || subtitles.length === 0) return null;

  return subtitles.map((sub, i) => {
    const safeText = (sub.text || '')
      .replace(/'/g, "\\'")
      .replace(/:/g, '\\:')
      .replace(/\[/g, '\\[')
      .replace(/\]/g, '\\]');

    const start = sub.start ?? i * segmentDuration;
    const end = sub.end ?? (i + 1) * segmentDuration;
    const display = `between(t,${start},${end})`;

    return `drawtext=text='${safeText}':fontcolor=white:fontsize=48:font=Arial:x=(w-text_w)/2:y=h-180:box=1:boxcolor=black@0.55:boxborderw=12:enable='${display}'`;
  }).join(',');
}

/**
 * Assemble final MP4: video + audio + subtitles.
 */
function assembleFinal(videoPath, audioPath, subtitleFilters, outputPath, duration) {
  return new Promise((resolve, reject) => {
    let cmd = ffmpeg()
      .input(videoPath)
      .input(audioPath)
      .inputOptions(['-t', String(duration)]);

    const videoOptions = [
      '-map 0:v:0',
      '-map 1:a:0',
      '-c:a', 'aac',
      '-b:a', '192k',
      '-c:v', 'libx264',
      '-preset', 'fast',
      '-crf', '22',
      '-pix_fmt', 'yuv420p',
      '-r', '30',
      '-movflags', '+faststart',
      '-t', String(duration)
    ];

    if (subtitleFilters) {
      cmd = cmd.videoFilters(subtitleFilters);
    }

    cmd
      .outputOptions(videoOptions)
      .output(outputPath)
      .on('start', cmdLine => console.log('FFmpeg started:', cmdLine))
      .on('progress', p => {
        if (p.percent) process.stdout.write(`\rProgress: ${Math.round(p.percent)}%`);
      })
      .on('end', () => { console.log('\nFFmpeg done'); resolve(); })
      .on('error', reject)
      .run();
  });
}

app.listen(PORT, () => {
  console.log(`FFmpeg microservice running on port ${PORT}`);
  console.log(`Health check: ${BASE_URL}/health`);
  console.log(`Assemble endpoint: POST ${BASE_URL}/assemble`);
});

module.exports = app;
