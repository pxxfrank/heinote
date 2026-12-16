import { useEffect, useState } from "react";
import { localDateKey } from "../../core/todos";

/** The viewer's local "today", kept current across midnight and when a
 *  suspended tab or computer wakes on another day. The date views and their
 *  counts read this, so a task planned for tomorrow rolls into today without
 *  a reload. */
export function useTodayKey(tzOffsetMinutes: number): string {
  const [todayKey, setTodayKey] = useState(() => localDateKey(new Date().toISOString(), tzOffsetMinutes));

  useEffect(() => {
    let timer = 0;
    const update = () => setTodayKey(localDateKey(new Date().toISOString(), tzOffsetMinutes));
    const schedule = () => {
      window.clearTimeout(timer);
      const now = new Date();
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 0, 50);
      timer = window.setTimeout(() => {
        update();
        schedule();
      }, Math.max(1000, nextMidnight.getTime() - now.getTime()));
    };
    const wake = () => {
      update();
      schedule();
    };
    update();
    schedule();
    window.addEventListener("focus", wake);
    document.addEventListener("visibilitychange", wake);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", wake);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [tzOffsetMinutes]);

  return todayKey;
}
