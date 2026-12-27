import { useEffect, useState } from "preact/hooks";

/** Re-render every `intervalMs` and return the current timestamp. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

/** True after `delayMs`, resets when key changes. */
export function useDelayedFlag(key: unknown, delayMs: number): boolean {
  const [flag, setFlag] = useState(false);
  useEffect(() => {
    setFlag(false);
    const id = window.setTimeout(() => setFlag(true), delayMs);
    return () => window.clearTimeout(id);
  }, [key, delayMs]);
  return flag;
}
