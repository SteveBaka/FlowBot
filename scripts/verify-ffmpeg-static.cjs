const fs = require('node:fs');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '..');
const binName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
const target = path.join(projectRoot, 'node_modules', 'ffmpeg-static', binName);

if (!fs.existsSync(target)) {
  console.error(`[verify-ffmpeg-static] missing ${target}`);
  console.error('[verify-ffmpeg-static] run `npm ci` (ffmpeg-static install script downloads the binary)');
  process.exit(1);
}

if (process.platform !== 'win32') {
  try {
    fs.accessSync(target, fs.constants.X_OK);
  } catch {
    console.error(`[verify-ffmpeg-static] ${target} is not executable`);
    process.exit(1);
  }
}

console.log(`[verify-ffmpeg-static] ok: ${target}`);
