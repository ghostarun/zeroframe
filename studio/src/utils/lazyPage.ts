import { lazy, type ComponentType, type LazyExoticComponent } from 'react';

type Load<T> = () => Promise<{ default: T }>;

const pages: Array<Load<unknown>> = [];
const RELOADED_KEY = 'zf_page_reload_at';

/** Waits until ZeroFrame answers again, then loads the page once more. */
async function loadLater<T>(load: Load<T>): Promise<{ default: T }> {
  while (!(await fetch('/api/health').then((r) => r.ok, () => false))) {
    await new Promise((resolve) => window.setTimeout(resolve, 1500));
  }
  try {
    return await load();
  } catch (err) {
    // The browser can remember the failure, and after an update the file has another name: only a fresh start helps.
    const last = Number(window.sessionStorage.getItem(RELOADED_KEY) ?? 0);
    if (Date.now() - last < 60_000) throw err;
    window.sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
    window.location.reload();
    return new Promise(() => {});
  }
}

/** Like React's `lazy`, for a page whose file could not be loaded because ZeroFrame was just not running. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function lazyPage<T extends ComponentType<any>>(load: Load<T>): LazyExoticComponent<T> {
  pages.push(load);
  return lazy(() => load().catch(() => loadLater(load)));
}

/** Loads all pages one after the other, so they also open while ZeroFrame does not answer. */
export async function preloadPages(): Promise<void> {
  // A loaded page can add the parts it loads itself.
  for (let i = 0; i < pages.length; i += 1) await pages[i]!().catch(() => {});
}
