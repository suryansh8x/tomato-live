import { useEffect, useState } from "preact/hooks";
import { serverNow } from "./api";

/** Re-render every `intervalMs` and return the current timestamp. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(() => serverNow());
  useEffect(() => {
    setNow(serverNow());
    const id = window.setInterval(() => setNow(serverNow()), intervalMs);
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
