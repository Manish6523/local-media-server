import { NextRequest, NextResponse } from 'next/server';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { PATHS } from '@/lib/paths';
import { FFMPEG } from '@/lib/ffmpeg';

const execFileAsync = promisify(execFile);
const IMG_CACHE_DIR = path.join(os.tmpdir(), 'vidlock-img-cache');

async function getResizedImagePath(srcPath: string, width: number, mtimeMs: number): Promise<string | null> {
  try {
    if (!fs.existsSync(IMG_CACHE_DIR)) fs.mkdirSync(IMG_CACHE_DIR, { recursive: true });
    const hash = crypto.createHash('md5').update(`${srcPath}:${width}:${mtimeMs}`).digest('hex');
    const outPath = path.join(IMG_CACHE_DIR, `${hash}.jpg`);
    if (fs.existsSync(outPath)) return outPath;

    await execFileAsync(FFMPEG, [
      '-y', '-v', 'quiet',
      '-i', srcPath,
      '-vf', `scale='min(${width},iw)':-2`,
      '-q:v', '4',
      '-frames:v', '1',
      outPath
    ], { timeout: 8000 });

    return fs.existsSync(outPath) ? outPath : null;
  } catch {
    return null;
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  const { path: routePath } = await params;
  
  if (!routePath || routePath.length < 2) {
    return new NextResponse('Not Found', { status: 404 });
  }

  const [type, ...rest] = routePath;
  const filename = rest.join('/');

  let basePath = '';
  if (type === 'posters') basePath = PATHS.posters;
  else if (type === 'backdrops') basePath = PATHS.backdrops;
  else if (type === 'thumbnails') basePath = PATHS.thumbnails;
  else {
    return new NextResponse('Not Found', { status: 404 });
  }

  const safePath = path.normalize(filename).replace(/^(\.\.[/\\])+/, "");
  let filePath = path.join(basePath, safePath);

  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return new NextResponse('Not Found', { status: 404 });
  }

  let stat = fs.statSync(filePath);
  const wParam = parseInt(request.nextUrl.searchParams.get('w') || '0', 10);
  let servedResized = false;
  if (wParam >= 120 && wParam <= 1280) {
    const resized = await getResizedImagePath(filePath, wParam, stat.mtimeMs);
    if (resized) {
      filePath = resized;
      stat = fs.statSync(filePath);
      servedResized = true;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  let mimeType = 'application/octet-stream';
  if (servedResized || ext === '.jpg' || ext === '.jpeg') mimeType = 'image/jpeg';
  else if (ext === '.png') mimeType = 'image/png';
  else if (ext === '.webp') mimeType = 'image/webp';

  const stream = fs.createReadStream(filePath);

  const webStream = new ReadableStream({
    start(controller) {
      stream.on('data', (chunk) => controller.enqueue(new Uint8Array(chunk as Buffer)));
      stream.on('end', () => controller.close());
      stream.on('error', (err) => controller.error(err));
    },
    cancel() {
      stream.destroy();
    },
  });

  return new NextResponse(webStream, {
    status: 200,
    headers: {
      'Content-Type': mimeType,
      'Content-Length': stat.size.toString(),
      'Cache-Control': servedResized ? 'public, max-age=604800, immutable' : 'public, max-age=86400',
    },
  });
}
