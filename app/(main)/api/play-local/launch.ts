// What to start for "Play on PC": a program and its arguments, never a shell command line, so nothing in a file
// name, a request or a setting can be read as a command.

export interface Launch { file: string; args: string[] }

/** Seconds to start at: a finite number, at least 0; anything else is 0. */
export function startSeconds(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n * 1000) / 1000 : 0;
}

/** The start option a known player understands, as separate arguments. */
export function startArgs(program: string, seconds: number): string[] {
  if (seconds <= 0) return [];
  const lower = program.toLowerCase();
  if (lower.includes("vlc")) return [`--start-time=${seconds}`];
  if (lower.includes("mpv")) return [`--start=${seconds}`];
  if (lower.includes("mpc-hc")) return ["/start", String(Math.round(seconds * 1000))];
  return [];
}

/** The system's own way of opening a file with its default program. */
export function openWithDefault(platform: NodeJS.Platform, filepath: string): Launch {
  if (platform === "win32") return { file: "explorer.exe", args: [filepath] };
  if (platform === "darwin") return { file: "open", args: [filepath] };
  return { file: "xdg-open", args: [filepath] };
}

/** A player program with the file and the start option. */
export function openWith(program: string, filepath: string, seconds: number): Launch {
  return { file: program, args: [filepath, ...startArgs(program, seconds)] };
}
