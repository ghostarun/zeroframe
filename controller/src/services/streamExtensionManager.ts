import { Router } from 'express';
import type { ControllerContext } from '../context.js';
import type { StreamExtensionRuntime } from '../stream/runtime.js';

export interface StreamExtensionStatus {
  enabled: boolean;
  loaded: boolean;
  overheadWhenDisabled: '0% (unloaded — zero timers, zero sockets, zero bus hooks)';
  diagnostics: {
    sseClients: number;
    lanDeckRunning: boolean;
    lanDeckPort: number;
    macroCount: number;
  } | null;
}

/**
 * Zero-Overhead Lazy Gatekeeper for the opt-in `ZeroFrame Stream` First-Party Extension.
 * - Contains ZERO static runtime imports from `../stream/*` (only `import type` erased at compile time).
 * - When `streamExtensionEnabled` is `false` (default): 0 stream modules imported, 0 timers,
 *   0 SSE hubs, 0 event bus subscriptions, 0 extra ports opened.
 */
export class StreamExtensionManager {
  private runtime: StreamExtensionRuntime | null = null;
  private loadingPromise: Promise<StreamExtensionRuntime> | null = null;
  public readonly router: Router;

  constructor(private readonly ctx: ControllerContext) {
    this.router = Router();

    this.router.get('/extension/status', (_req, res) => {
      res.json(this.getStatus());
    });

    this.router.post('/extension/toggle', async (req, res) => {
      try {
        const enabled = Boolean(req.body?.enabled);
        const status = await this.setEnabled(enabled);
        this.ctx.sse.broadcast('stream.extension_changed', status);
        res.json(status);
      } catch (err) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    });

    // Delegate all remaining /api/stream/* traffic ONLY when lazily loaded & enabled
    this.router.use((req, res, next) => {
      if (!this.runtime) {
        res.status(409).json({
          enabled: false,
          loaded: false,
          error: 'ZeroFrame Stream extension is disabled. Enable it in Settings → Stream Extension.',
        });
        return;
      }
      this.runtime.router(req, res, next);
    });
  }

  public isLoaded(): boolean {
    return this.runtime !== null;
  }

  public getActiveLanDeckToken(): string | null {
    return this.runtime ? this.runtime.lanDeck.getToken() : null;
  }

  public getStatus(): StreamExtensionStatus {
    const enabled = Boolean(this.ctx.db.getSettings().streamExtensionEnabled);
    return {
      enabled,
      loaded: this.runtime !== null,
      overheadWhenDisabled: '0% (unloaded — zero timers, zero sockets, zero bus hooks)',
      diagnostics: this.runtime ? this.runtime.getDiagnostics() : null,
    };
  }

  /**
   * Called once at startup: only lazy-imports the Stream runtime if the user explicitly left it ON.
   * Never crashes controller boot if Stream fails to load (P2 boot resilience).
   */
  public async initIfEnabled(): Promise<void> {
    if (this.ctx.db.getSettings().streamExtensionEnabled) {
      try {
        await this.enable();
      } catch (err) {
        console.error('[ZeroFrame][Stream] Failed to restore Stream extension at boot; falling back to OFF:', err);
        this.ctx.db.updateSettings({ streamExtensionEnabled: false });
      }
    }
  }

  public async setEnabled(enabled: boolean): Promise<StreamExtensionStatus> {
    if (enabled) {
      // Load runtime FIRST; only persist enabled=true after startup succeeds (P2 boot resilience)
      await this.enable();
      this.ctx.db.updateSettings({ streamExtensionEnabled: true });
    } else {
      this.ctx.db.updateSettings({ streamExtensionEnabled: false });
      await this.disable();
    }
    return this.getStatus();
  }

  public async enable(): Promise<StreamExtensionRuntime> {
    if (this.runtime) return this.runtime;
    if (this.loadingPromise) return this.loadingPromise;

    // True dynamic lazy ESM import — NEVER executed while extension is OFF!
    this.loadingPromise = (async () => {
      const mod = await import('../stream/runtime.js');
      const rt = await mod.createStreamExtensionRuntime(this.ctx);
      this.runtime = rt;
      return rt;
    })();

    try {
      return await this.loadingPromise;
    } finally {
      this.loadingPromise = null;
    }
  }

  public async disable(): Promise<void> {
    if (this.loadingPromise) {
      try {
        await this.loadingPromise;
      } catch {
        // ignore
      }
    }
    if (this.runtime) {
      const rt = this.runtime;
      this.runtime = null;
      await rt.dispose();
    }
  }

  public async dispose(): Promise<void> {
    await this.disable();
  }
}
