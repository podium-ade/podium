import { useEffect, useState } from "react";

/** useNow is the time, moved on every half minute: "in 3 minutes" moves, and so does today. */
export function useNow(everyMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(id);
  }, [everyMs]);
  return now;
}
