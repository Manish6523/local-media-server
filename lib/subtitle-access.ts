// Path rules for the subtitle routes. Kept free of project imports so it can be tested on its own.
import fs from "fs";
import path from "path";

const SUBTITLE_EXTENSIONS = [".srt", ".vtt", ".ass", ".ssa", ".sub"];

const isSubtitle = (file: string) => SUBTITLE_EXTENSIONS.includes(path.extname(file).toLowerCase());

function realPath(file: string): string | null {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

function isInside(root: string, file: string): boolean {
  const relative = path.relative(root, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * A subtitle may be read or deleted only if it really is a subtitle file and it lives under a
 * configured media folder, or beside a file in the library. Symlinks are resolved first.
 */
export function isAllowedSubtitlePath(
  filePath: string,
  { mediaRoots, mediaFiles }: { mediaRoots: string[]; mediaFiles: string[] },
): boolean {
  const real = realPath(path.resolve(filePath));
  if (!real || !isSubtitle(filePath) || !isSubtitle(real)) return false;

  const inMediaRoot = mediaRoots.some((root) => {
    const realRoot = root ? realPath(root) : null;
    return realRoot !== null && isInside(realRoot, real);
  });
  return inMediaRoot || mediaFiles.some((file) => realPath(path.dirname(file)) === path.dirname(real));
}

/** File name for a downloaded subtitle. Request values cannot introduce path separators. */
export function subtitleFileName(videoBasename: string, subName: string, language: string): string {
  const safeName = String(subName).replace(/[^a-z0-9._-]/gi, "_");
  const safeLanguage = String(language).replace(/[^a-z0-9-]/gi, "_");
  return `${videoBasename}.${safeName}.${safeLanguage}.srt`;
}
