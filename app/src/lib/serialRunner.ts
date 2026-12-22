/**
 * FILE PURPOSE: Runs an async job one at a time without losing requests
 * (issue 46, SIM binding).
 *
 * Why this exists: the SIM check is triggered from several places (app
 * start, sign-in, return to the front, an hourly timer). The first version
 * simply ignored a trigger while a check was already running. On a cold
 * start that lost the only check that mattered: a check began before the
 * saved sign-in had loaded (no user, so it did nothing), the sign-in then
 * loaded and asked for a check, that request was dropped as "already
 * running", and the first result was thrown away because the user had
 * changed. Net effect: no check at all after reopening the app. Found on a
 * real phone (OnePlus Nord 2T, Android 14) on 2026-12-22.
 *
 * The rule now: a request that arrives while a run is in progress is
 * remembered, and one more run starts as soon as the current one ends.
 * Several requests during one run still cause only one extra run, so a
 * burst of triggers cannot pile up work.
 */
export function createSerialRunner(job: () => Promise<void>): () => Promise<void> {
  let running = false;
  let again = false;
  let current: Promise<void> = Promise.resolve();

  const loop = async () => {
    try {
      do {
        again = false;
        try {
          await job();
        } catch {
          // A failed run must not stop later runs.
        }
      } while (again);
    } finally {
      running = false;
    }
  };

  return () => {
    if (running) {
      again = true;
      return current;
    }
    running = true;
    current = loop();
    return current;
  };
}
