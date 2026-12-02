"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";

const clock = (s: number) => {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
};

/** Where the title was left (s): 0 when it was not, or was finished. */
function askProgress(mediaId: number): Promise<number> {
  return fetch(`/api/media?id=${mediaId}`)
    .then((r) => (r.ok ? r.json() : null))
    .then((m: { watch_progress?: number; is_watched?: number } | null) => (m && !m.is_watched && (m.watch_progress ?? 0) >= 5 ? m.watch_progress! : 0))
    .catch(() => 0);
}

/** Undefined while asked for; `asked` is the question under way, for a press that comes before the answer. */
function useProgress(mediaId: number | null): { progress: number | undefined; asked: React.RefObject<Promise<number> | null> } {
  const [progress, setProgress] = useState<{ id: number; at: number } | null>(null);
  const asked = useRef<Promise<number> | null>(null);
  useEffect(() => {
    if (mediaId === null) return;
    let isOver = false;
    const question = askProgress(mediaId);
    asked.current = question;
    question.then((at) => { if (!isOver) setProgress({ id: mediaId, at }); });
    return () => { isOver = true; };
  }, [mediaId]);
  return { progress: mediaId === null ? 0 : progress?.id === mediaId ? progress.at : undefined, asked };
}

/**
 * Creates the room: for a half-watched title with the choice of where everyone starts, "Resume from 12:30" or "Start over".
 * Only the host's progress is ever saved, so this is the host's own.
 */
export default function ResumeChoice({
  mediaId, disabled, creating, onCreate, primary, secondary, createLabel,
}: {
  mediaId: number | null;
  disabled: boolean;
  creating: boolean;
  onCreate(startPosition: number): void;
  primary: string;
  secondary: string;
  createLabel: ReactNode;
}) {
  const { progress, asked } = useProgress(mediaId);
  // Pressed before it is known where the title was left: created once it is known, unless there is a choice to make.
  const [isWaiting, setIsWaiting] = useState(false);
  const latest = useRef(onCreate);
  useEffect(() => { latest.current = onCreate; });

  const createSoon = () => {
    const question = asked.current;
    if (!question) return onCreate(0);
    setIsWaiting(true);
    question.then((at) => {
      setIsWaiting(false);
      if (at === 0) latest.current(0);
    });
  };

  if (creating || (isWaiting && progress === undefined)) {
    return (
      <button disabled className={primary}>
        <Loader2 className="w-4 h-4 animate-spin" /> Creating...
      </button>
    );
  }
  if (!progress) {
    return (
      <button onClick={() => (progress === undefined ? createSoon() : onCreate(0))} disabled={disabled} className={primary}>
        {createLabel}
      </button>
    );
  }
  return (
    <div className="space-y-2">
      <button onClick={() => onCreate(progress)} disabled={disabled} className={primary}>
        Resume from {clock(progress)}
      </button>
      <button onClick={() => onCreate(0)} disabled={disabled} className={secondary}>
        Start over
      </button>
    </div>
  );
}
