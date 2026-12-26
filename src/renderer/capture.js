/* global navigator, ImageCapture, OffscreenCanvas, FileReader */
// Hidden helper page: keeps a low-frame-rate stream of each monitor open while
// you're in a game, and hands the middle of the current frame to the app as a PNG.
// Opening the stream once is far cheaper than a fresh screenshot every scan.

const streams = new Map(); // displayId -> { track, cap }

// list: [{ displayId, sourceId, width, height }]
async function startStreams(list) {
  for (const s of list) {
    if (streams.has(s.displayId)) continue;
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        mandatory: {
          chromeMediaSource: 'desktop',
          chromeMediaSourceId: s.sourceId,
          maxWidth: s.width,
          maxHeight: s.height,
          maxFrameRate: 3,
        },
      },
    });
    const track = stream.getVideoTracks()[0];
    streams.set(s.displayId, { track, cap: new ImageCapture(track) });
  }
  return [...streams.keys()];
}

function stopStreams() {
  for (const s of streams.values()) s.track.stop();
  streams.clear();
}

// Close every stream but this monitor's.
function keepStream(displayId) {
  for (const [id, s] of streams) if (id !== displayId) { s.track.stop(); streams.delete(id); }
}

// crop: fractions of the frame { x, y, w, h }; maxWidth: downscale the crop to this width.
async function grabCrop(displayId, crop, maxWidth) {
  const s = streams.get(displayId);
  if (!s || s.track.readyState !== 'live') return null;
  const bmp = await s.cap.grabFrame();
  const W = bmp.width;
  const H = bmp.height;
  const sx = Math.round(W * crop.x);
  const sy = Math.round(H * crop.y);
  const sw = Math.round(W * crop.w);
  const sh = Math.round(H * crop.h);
  const scale = Math.min(1, maxWidth / sw);
  const canvas = new OffscreenCanvas(Math.round(sw * scale), Math.round(sh * scale));
  // The pixels are only read back, so keep the canvas out of the graphics card's memory.
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  const dataUrl = await new Promise((resolve) => {
    const fr = new FileReader();
    fr.onload = () => resolve(fr.result);
    fr.readAsDataURL(blob);
  });
  return { frameWidth: W, frameHeight: H, crop: { x: sx, y: sy, w: sw, h: sh }, scale, png: dataUrl.split(',')[1] };
}

window.startStreams = startStreams;
window.stopStreams = stopStreams;
window.keepStream = keepStream;
window.grabCrop = grabCrop;
