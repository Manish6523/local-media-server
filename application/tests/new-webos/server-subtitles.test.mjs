// The path rules behind /api/subtitle-file and /api/subtitles/download.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAllowedSubtitlePath, subtitleFileName } from '../../../lib/subtitle-access.ts';

let root, videos, outside, rules;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlock-sub-'));
  videos = path.join(root, 'videos');
  outside = path.join(root, 'outside');
  const loose = path.join(root, 'loose');
  for (const d of [videos, path.join(videos, 'Show', 'Subs'), outside, loose]) fs.mkdirSync(d, { recursive: true });
  for (const f of [path.join(videos, 'a.srt'), path.join(videos, 'Show', 'Subs', 'b.vtt'), path.join(videos, 'secret.txt'),
    path.join(outside, 'c.srt'), path.join(loose, 'd.srt'), path.join(loose, 'movie.mp4')]) fs.writeFileSync(f, 'x');
  fs.symlinkSync(path.join(outside, 'c.srt'), path.join(videos, 'link.srt'));
  fs.symlinkSync('/etc/hostname', path.join(videos, 'host.srt'));
  rules = { mediaRoots: [videos], mediaFiles: [path.join(loose, 'movie.mp4')] };
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('allows subtitles under a media folder or beside a library file', () => {
  assert.equal(isAllowedSubtitlePath(path.join(videos, 'a.srt'), rules), true);
  assert.equal(isAllowedSubtitlePath(path.join(videos, 'Show', 'Subs', 'b.vtt'), rules), true);
  assert.equal(isAllowedSubtitlePath(path.join(root, 'loose', 'd.srt'), rules), true);
});

test('refuses non-subtitle files, outside folders, traversal and symlink escapes', () => {
  for (const p of ['/etc/passwd', path.join(videos, 'secret.txt'), path.join(outside, 'c.srt'),
    `${videos}/../outside/c.srt`, path.join(videos, 'link.srt'), path.join(videos, 'host.srt'),
    path.join(videos, 'missing.srt')]) {
    assert.equal(isAllowedSubtitlePath(p, rules), false, p);
  }
});

test('an empty media folder entry does not open up the filesystem', () => {
  assert.equal(isAllowedSubtitlePath(path.join(outside, 'c.srt'), { mediaRoots: [''], mediaFiles: [] }), false);
});

test('downloaded subtitle names cannot leave the video folder', () => {
  const name = subtitleFileName('Movie', '../../evil/name', '../../../tmp/x');
  assert.equal(path.basename(name), name);
  assert.ok(name.startsWith('Movie.') && name.endsWith('.srt'), name);
  assert.equal(subtitleFileName('Movie', 'English SDH', 'pt-BR'), 'Movie.English_SDH.pt-BR.srt');
});
