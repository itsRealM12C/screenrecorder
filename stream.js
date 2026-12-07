const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn, execFile, execFileSync } = require('child_process');

const FFMPEG = './ffmpeg/ffmpeg';
const FRAMES_DIR = path.join(process.cwd(), '.frames');
const JPG_PATH = path.join(FRAMES_DIR, 'capture.jpg');
const OUT_MP4 = path.join(process.cwd(), '.stream.mp4');
const DEVICES = ['hw:0,10', 'hw:0,12', 'hw:0,13'];
const RATE = 48000;
const CHANNELS = 2;
const BITS = 16;
const FPS = 5;
const FRAME_MS = Math.round(1000 / FPS);
const IMG_DELAY_MS = 350;
const PORT = 2345;

const MAX_FILE_BYTES = 256 * 1024 * 1024;
const MIN_FREE_KB = 64 * 1024;

fs.mkdirSync(FRAMES_DIR, { recursive: true });

const LUNA_ARGS = [
  '-n', '1', '-f',
  'luna://com.webos.service.capture/executeOneShot',
  JSON.stringify({ path: JPG_PATH, method: 'DISPLAY', format: 'JPG', width: 1920, height: 1080 }),
];

var stopped = false;
var restarting = false;
var ff = null;
var vIn = null;
var aIn = null;
var arecord = null;
var mjpegClients = [];
var wavClients = [];
var frameCounter = 0;
var startTime = Date.now();
var nextFrameIdx = 0;
var latestJpg = null;
var capturing = false;

function pad(n, len) {
  return String(n).padStart(len || 2, '0');
}

function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || (year % 400 === 0);
}

function buildEventFilename(d) {
  var date = d || new Date();
  var year = date.getFullYear();
  var month = pad(date.getMonth() + 1, 2);
  var day = pad(date.getDate(), 2);
  var jsDay = date.getDay();
  var mondayBasedWd = pad(jsDay === 0 ? 7 : jsDay, 2);

  var startOfYear = new Date(date.getFullYear(), 0, 1);
  var diffDays = Math.floor((new Date(date.getFullYear(), date.getMonth(), date.getDate()) - startOfYear) / 86400000) + 1;
  var dayOfYear = pad(diffDays, 3);
  var leapFlag = isLeapYear(year) ? '01' : '00';

  var hours = pad(date.getHours(), 2);
  var minutes = pad(date.getMinutes(), 2);
  var seconds = pad(date.getSeconds(), 2);
  var ms = pad(date.getMilliseconds(), 3);

  return (
    year + '_' +
    month + '_' +
    day + '_' +
    mondayBasedWd + '_' +
    dayOfYear + '_' +
    leapFlag + '_' +
    hours + '_' +
    minutes + '_' +
    seconds + '_' +
    ms + '.mp4'
  );
}

function wavHeader(sampleRate, channels, bitsPerSample) {
  var byteRate = sampleRate * channels * (bitsPerSample / 8);
  var blockAlign = channels * (bitsPerSample / 8);
  var dataSize = 0x7fffffff;
  var buf = Buffer.alloc(44);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

function broadcastMjpeg(jpgBuf) {
  for (var i = mjpegClients.length - 1; i >= 0; i--) {
    var res = mjpegClients[i];
    if (res.writableEnded || res.destroyed) {
      mjpegClients.splice(i, 1);
      continue;
    }
    try {
      res.write(
        '--frame\r\n' +
        'Content-Type: image/jpeg\r\n' +
        'Content-Length: ' + jpgBuf.length + '\r\n\r\n'
      );
      res.write(jpgBuf);
      res.write('\r\n');
    } catch (e) {
      mjpegClients.splice(i, 1);
    }
  }
}

function broadcastWav(pcmBuf) {
  for (var i = wavClients.length - 1; i >= 0; i--) {
    var res = wavClients[i];
    if (res.writableEnded || res.destroyed) {
      wavClients.splice(i, 1);
      continue;
    }
    try {
      res.write(pcmBuf);
    } catch (e) {
      wavClients.splice(i, 1);
    }
  }
}

function cleanupFramesDir() {
  try {
    if (fs.existsSync(FRAMES_DIR)) {
      var entries = fs.readdirSync(FRAMES_DIR);
      for (var i = 0; i < entries.length; i++) {
        try {
          fs.rmSync(path.join(FRAMES_DIR, entries[i]), { recursive: true, force: true });
        } catch (e) {}
      }
      fs.rmdirSync(FRAMES_DIR);
    }
  } catch (e) {}
  try {
    execFileSync('rm', ['-rf', FRAMES_DIR], { stdio: 'ignore' });
  } catch (e) {}
}

function pkillArecord(cb) {
  execFile('pkill', ['arecord'], function () {
    setTimeout(cb, 150);
  });
}

function startFfmpeg(onReady) {
  var proc = spawn(FFMPEG, [
    '-y',
    '-thread_queue_size', '64',
    '-framerate', String(FPS),
    '-f', 'mjpeg',
    '-i', 'pipe:3',
    '-thread_queue_size', '64',
    '-f', 's16le',
    '-ar', String(RATE),
    '-ac', String(CHANNELS),
    '-i', 'pipe:4',
    '-fps_mode', 'cfr',
    '-r', String(FPS),
    '-g', String(FPS),
    '-c:v', 'mpeg4',
    '-q:v', '4',
    '-pix_fmt', 'yuv420p',
    '-af', 'aresample=async=1:first_pts=0',
    '-c:a', 'aac',
    '-b:a', '128k',
    '-movflags', '+faststart',
    OUT_MP4,
  ], {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
  });

  ff = proc;
  vIn = proc.stdio[3];
  aIn = proc.stdio[4];
  vIn.on('error', function () {});
  aIn.on('error', function () {});
  proc.stderr.on('data', function (d) { process.stderr.write(d); });
  proc.on('error', function (e) { console.error('ffmpeg:', e.message); });

  startTime = Date.now();
  nextFrameIdx = 0;

  if (onReady) onReady(proc);
  return proc;
}

function stopFfmpeg(cb) {
  var proc = ff;
  if (!proc || proc.exitCode !== null) {
    if (cb) cb();
    return;
  }

  var done = false;
  function finishOnce() {
    if (done) return;
    done = true;
    if (cb) cb();
  }

  proc.once('exit', function () {
    clearTimeout(killTimer);
    setTimeout(finishOnce, 200);
  });

  try { if (aIn && !aIn.writableEnded) aIn.end(); } catch (e) {}
  try { if (vIn && !vIn.writableEnded) vIn.end(); } catch (e) {}
  try { proc.kill('SIGINT'); } catch (e) {}

  var killTimer = setTimeout(function () {
    try { proc.kill('SIGTERM'); } catch (e) {}
    setTimeout(finishOnce, 1000);
  }, 4000);
}

function startArecord(idx) {
  if (stopped) return;
  if (idx >= DEVICES.length) {
    console.error('All ALSA devices busy');
    return;
  }

  var dev = DEVICES[idx];
  var switched = false;
  var errBuf = '';

  var proc = spawn('arecord', [
    '-D', dev,
    '-f', 'S16_LE',
    '-c', String(CHANNELS),
    '-r', String(RATE),
    '-t', 'raw',
  ]);
  arecord = proc;

  proc.stdout.on('data', function (chunk) {
    if (stopped) return;
    if (!restarting && aIn && !aIn.writableEnded && !aIn.destroyed) {
      aIn.write(chunk);
    }
    broadcastWav(chunk);
  });

  proc.stderr.on('data', function (d) {
    var s = d.toString();
    errBuf += s;
    process.stderr.write('[' + dev + '] ' + s);

    if (!switched && errBuf.indexOf('audio open error: Device or resource busy') !== -1) {
      switched = true;
      try { proc.kill('SIGTERM'); } catch (e) {}
      pkillArecord(function () {
        startArecord(idx + 1);
      });
    }
  });

  proc.on('error', function (err) {
    console.error('arecord [' + dev + ']:', err.message);
  });
}

startFfmpeg(function () {
  startArecord(0);
});

function saveFrameCopy(buf) {
  if (stopped) return;
  frameCounter++;
  var name = 'frame_' + String(frameCounter).padStart(6, '0') + '.jpg';
  try {
    fs.mkdirSync(FRAMES_DIR, { recursive: true });
    fs.writeFileSync(path.join(FRAMES_DIR, name), buf);
  } catch (e) {}
}

function triggerShot() {
  if (capturing || stopped) return;
  capturing = true;
  execFile('luna-send', LUNA_ARGS, function (err) {
    if (err || stopped) {
      capturing = false;
      return;
    }
    fs.readFile(JPG_PATH, function (rErr, buf) {
      capturing = false;
      if (stopped) return;
      if (!rErr && buf && buf.length > 0) {
        latestJpg = buf;
        saveFrameCopy(buf);
        broadcastMjpeg(buf);
      }
    });
  });
}

var pace = setInterval(function () {
  if (stopped || restarting || !vIn || vIn.writableEnded || vIn.destroyed) return;
  var elapsed = Date.now() - startTime;
  var targetIdx = Math.floor(elapsed / FRAME_MS);
  if (!capturing) triggerShot();
  while (nextFrameIdx <= targetIdx && latestJpg && !vIn.writableEnded && !vIn.destroyed) {
    vIn.write(latestJpg);
    nextFrameIdx++;
  }
}, 50);

triggerShot();

var guard = setInterval(function () {
  if (stopped) return;
  fs.stat(OUT_MP4, function (stErr, st) {
    if (!stErr && st && st.size >= MAX_FILE_BYTES) {
      console.error('Hit max output size (' + MAX_FILE_BYTES + ' bytes), stopping.');
      finish();
    }
  });
  execFile('df', ['-k', process.cwd()], function (dfErr, stdout) {
    if (dfErr || !stdout) return;
    var lines = stdout.trim().split('\n');
    if (lines.length < 2) return;
    var cols = lines[lines.length - 1].trim().split(/\s+/);
    var availKb = parseInt(cols[3], 10);
    if (!isNaN(availKb) && availKb < MIN_FREE_KB) {
      console.error('Low disk space (' + availKb + ' KB), stopping.');
      finish();
    }
  });
}, 5000);

const server = http.createServer(function (req, res) {
  var reqPath = req.url.split('?')[0];

  if (reqPath === '/stream.mjpg') {
    res.writeHead(200, {
      'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
      'Cache-Control': 'no-cache, no-store, must-revalidate',
      'Connection': 'keep-alive',
    });
    mjpegClients.push(res);
    if (latestJpg) broadcastMjpeg(latestJpg);
    req.on('close', function () {
      var idx = mjpegClients.indexOf(res);
      if (idx !== -1) mjpegClients.splice(idx, 1);
    });
    return;
  }

  if (reqPath === '/stream.wav') {
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });
    res.write(wavHeader(RATE, CHANNELS, BITS));
    wavClients.push(res);
    req.on('close', function () {
      var idx = wavClients.indexOf(res);
      if (idx !== -1) wavClients.splice(idx, 1);
    });
    return;
  }

  if (reqPath === '/download') {
    if (restarting) {
      res.writeHead(409, { 'Content-Type': 'text/plain' });
      res.end('Restarting recorder');
      return;
    }
    restarting = true;
    stopFfmpeg(function () {
      var filename = buildEventFilename(new Date());
      fs.stat(OUT_MP4, function (err, stat) {
        if (err || !stat || stat.size === 0) {
          restarting = false;
          if (!stopped) startFfmpeg();
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('Recording not available yet');
          return;
        }
        res.writeHead(200, {
          'Content-Length': stat.size,
          'Content-Type': 'video/mp4',
          'Content-Disposition': 'attachment; filename="' + filename + '"; filename*=UTF-8\'\'' + encodeURIComponent(filename),
          'X-Content-Type-Options': 'nosniff',
        });
        var stream = fs.createReadStream(OUT_MP4);
        stream.on('close', function () {
          restarting = false;
          if (!stopped) startFfmpeg();
        });
        stream.on('error', function () {
          restarting = false;
          if (!stopped) startFfmpeg();
        });
        stream.pipe(res);
      });
    });
    return;
  }

  res.writeHead(200, { 'Content-Type': 'text/html' });
  res.end(
    '<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>' +
    '*{box-sizing:border-box;-webkit-tap-highlight-color:rgba(255,255,255,0)}' +
    'body{margin:0;background:#000;color:#f5f5f7;font-family:system-ui,-apple-system,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;height:100vh;gap:14px;padding:12px}' +
    '#liveImg{max-width:100%;max-height:78vh;border-radius:14px;background:#050505}' +
    '.bar{display:flex;gap:10px;flex-wrap:wrap;justify-content:center}' +
    '.btn{background:#121216;color:#fff;border:1px solid #2b2b34;border-radius:999px;padding:12px 24px;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none;transition:background .15s,border-color .15s,transform .1s}' +
    '.btn:hover:not(:disabled){background:#1b1b22;border-color:#444452}' +
    '.btn:active:not(:disabled){transform:scale(0.97);background:#24242e}' +
    '.btn:disabled{opacity:.75;cursor:default;border-color:#3a3a46}' +
    '#aud{display:none}' +
    '</style></head><body>' +
    '<img id="liveImg">' +
    '<div class="bar">' +
    '<button id="startBtn" class="btn" type="button">Start Live A/V</button>' +
    '<button id="dlBtn" class="btn" type="button">Download MP4</button>' +
    '</div>' +
    '<audio id="aud"></audio>' +
    '<script>' +
    'var IMG_DELAY_MS=' + IMG_DELAY_MS + ';' +
    'var img=document.getElementById("liveImg");' +
    'var a=document.getElementById("aud");' +
    'var btn=document.getElementById("startBtn");' +
    'var dlBtn=document.getElementById("dlBtn");' +
    'var started=false;' +
    'btn.addEventListener("click",function(){' +
    'if(started)return;' +
    'started=true;btn.disabled=true;' +
    'var ts=Date.now();' +
    'a.muted=false;a.volume=1.0;' +
    'a.src="/stream.wav?t="+ts;' +
    'a.play().catch(function(){});' +
    'setTimeout(function(){img.src="/stream.mjpg?t="+ts;},IMG_DELAY_MS);' +
    'btn.textContent="Live A/V Active";' +
    '});' +
    'dlBtn.addEventListener("click",function(){' +
    'dlBtn.disabled=true;dlBtn.textContent="Saving MP4...";' +
    'window.location.href="/download?t="+Date.now();' +
    'setTimeout(function(){dlBtn.disabled=false;dlBtn.textContent="Download MP4";},3500);' +
    '});' +
    '</script>' +
    '</body></html>'
  );
});

server.listen(PORT, '0.0.0.0', function () {
  console.log('Live view:    http://0.0.0.0:' + PORT + '/');
  console.log('Download MP4: http://0.0.0.0:' + PORT + '/download');
  console.log('Recorded MP4: ' + OUT_MP4);
});

function finish() {
  if (stopped) return;
  stopped = true;
  clearInterval(pace);
  clearInterval(guard);
  cleanupFramesDir();
  try { server.close(); } catch (e) {}

  for (var i = 0; i < mjpegClients.length; i++) {
    try { mjpegClients[i].end(); } catch (e) {}
  }
  for (var j = 0; j < wavClients.length; j++) {
    try { wavClients[j].end(); } catch (e) {}
  }

  if (arecord) {
    try { arecord.kill('SIGTERM'); } catch (e) {}
  }

  pkillArecord(function () {
    stopFfmpeg(function () {
      cleanupFramesDir();
      process.exit(0);
    });
  });
}

process.on('SIGINT', finish);
process.on('SIGTERM', finish);
process.on('exit', cleanupFramesDir);

