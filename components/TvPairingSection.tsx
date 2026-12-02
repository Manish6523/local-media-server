"use client";
import { useCallback, useEffect, useState } from "react";
import { Tv } from "lucide-react";
import { Button } from "@/components/ui/button";

interface PairedTv { id: string; name: string; createdAt: number; lastSeen: number }

const when = (ms: number) => new Date(ms).toLocaleString();

/** Settings → TVs: make a pairing code for the TV app, and the list of paired TVs with "Remove". */
export default function TvPairingSection() {
  const [tvs, setTvs] = useState<PairedTv[]>([]);
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/tv-pair?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { pairings: PairedTv[]; codeExpiresAt: number | null };
      setTvs(data.pairings);
      // The code was used (or replaced): stop showing it.
      if (data.codeExpiresAt === null) setCode(null);
    } catch {
      setError("Could not load the paired TVs");
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // While a code is shown: count down, and watch for the TV that uses it.
  useEffect(() => {
    if (!code) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(load, 2000);
    return () => { clearInterval(tick); clearInterval(poll); };
  }, [code, load]);

  const left = code ? Math.max(0, Math.ceil((code.expiresAt - now) / 1000)) : 0;
  useEffect(() => { if (code && left === 0) setCode(null); }, [code, left]);

  const makeCode = async () => {
    setError(null);
    try {
      const res = await fetch("/api/tv-pair/code", { method: "POST" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setNow(Date.now());
      setCode(await res.json());
    } catch {
      setError("Could not make a pairing code");
    }
  };

  const remove = async (id: string) => {
    setError(null);
    try {
      const res = await fetch(`/api/tv-pair/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`HTTP ${res.status}`);
    } catch {
      setError("Could not remove the TV");
    }
    load();
  };

  return (
    <section className="space-y-6" id="tvs">
      <h2 className="text-xl font-bold text-white tracking-tight flex items-center gap-2 border-b border-white/10 pb-4">
        <Tv className="w-5 h-5 text-sky-400" />
        TVs
      </h2>
      <div className="glass-card overflow-hidden">
        <div className="p-6 md:p-8 space-y-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div>
              <h3 className="text-white font-bold mb-1">Pair a TV</h3>
              <p className="text-sm text-white/60">The TV app works with this server only once it is paired.</p>
            </div>
            <Button id="tv-pair-new" onClick={makeCode} className="bg-sky-500 hover:bg-sky-600 text-white font-bold shrink-0">
              {code ? "New code" : "Pair a TV"}
            </Button>
          </div>

          {code && (
            <div className="rounded-2xl border border-white/10 bg-black/30 p-6 text-center space-y-3">
              <div id="tv-pair-code" className="font-mono text-5xl md:text-6xl font-bold tracking-[0.3em] text-white">{code.code}</div>
              <div id="tv-pair-countdown" className="text-sm text-white/60">
                Valid for {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}
              </div>
              <div className="text-sm text-white/80">On the TV: Settings → Pair with your server</div>
            </div>
          )}

          {error && <p className="text-sm text-red-400">{error}</p>}

          <div className="space-y-2">
            {tvs.length === 0 ? (
              <p className="text-sm text-white/50">No TV is paired.</p>
            ) : tvs.map((tv) => (
              <div key={tv.id} data-tv-id={tv.id} className="flex items-center justify-between gap-4 rounded-xl border border-white/10 bg-white/[0.03] px-4 py-3">
                <div className="min-w-0">
                  <div className="font-semibold text-white truncate">{tv.name}</div>
                  <div className="text-xs text-white/50">Paired on {when(tv.createdAt)} · Last seen {when(tv.lastSeen)}</div>
                </div>
                <Button data-tv-remove={tv.id} onClick={() => remove(tv.id)} variant="destructive"
                  className="bg-red-500/20 text-red-400 hover:bg-red-500/40 shrink-0">
                  Remove
                </Button>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
