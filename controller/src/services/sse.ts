import type { Response } from 'express';

export interface SseClient {
  id: number;
  res: Response;
}

const MAX_SSE_CLIENTS = 64;

/**
 * Lightweight Server-Sent Events hub for ZeroFrame Clip Studio live updates.
 * Zero idle overhead when Clip Studio is closed during competitive gaming.
 * Bounded to 64 concurrent clients with clean teardown on disconnect/shutdown.
 */
export class SseHub {
  private readonly clients = new Map<number, Response>();
  private readonly internalListeners = new Set<(event: string, data: unknown) => void>();
  private nextId = 1;

  subscribeInternal(listener: (event: string, data: unknown) => void): () => void {
    this.internalListeners.add(listener);
    return () => {
      this.internalListeners.delete(listener);
    };
  }

  getInternalListenerCount(): number {
    return this.internalListeners.size;
  }

  subscribe(res: Response): number {
    // Evict oldest client if cap is reached to prevent unbounded FD/memory growth
    while (this.clients.size >= MAX_SSE_CLIENTS) {
      const oldestEntry = this.clients.entries().next().value as [number, Response] | undefined;
      if (!oldestEntry) break;
      const [oldId, oldRes] = oldestEntry;
      this.clients.delete(oldId);
      try {
        if (!oldRes.writableEnded && !oldRes.destroyed) {
          oldRes.end();
        }
      } catch {
        // ignore
      }
    }

    const id = this.nextId++;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    this.clients.set(id, res);
    this.sendTo(res, 'connected', {
      clientId: id,
      timestamp: new Date().toISOString(),
    });

    const heartbeat = setInterval(() => {
      if (!this.clients.has(id) || res.writableEnded || res.destroyed) {
        this.clients.delete(id);
        clearInterval(heartbeat);
        return;
      }
      try {
        res.write(': heartbeat\n\n');
      } catch {
        this.clients.delete(id);
        clearInterval(heartbeat);
      }
    }, 25_000);
    heartbeat.unref?.();

    res.on('close', () => {
      clearInterval(heartbeat);
      this.clients.delete(id);
    });

    return id;
  }

  broadcast(event: string, data: unknown): void {
    if (this.internalListeners.size > 0) {
      for (const listener of this.internalListeners) {
        try {
          listener(event, data);
        } catch {
          // Isolate extension listeners from core ZeroFrame broadcasts
        }
      }
    }
    for (const [id, res] of this.clients.entries()) {
      if (res.writableEnded || res.destroyed) {
        this.clients.delete(id);
        continue;
      }
      try {
        this.sendTo(res, event, data);
      } catch {
        this.clients.delete(id);
      }
    }
  }

  getClientCount(): number {
    return this.clients.size;
  }

  closeAll(): void {
    for (const res of this.clients.values()) {
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      } catch {
        // ignore
      }
    }
    this.clients.clear();
  }

  private sendTo(res: Response, event: string, data: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}
