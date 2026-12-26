// ZeroFrame Squad Hub — child-side wiring (W5). Loaded by hubChildMain.ts via `./hubWiring.js`.
// Connects the SQLite store (hubDb.ts) and the media vault (vault.ts) for the supervised :4440 child.
// Only the hub child process ever calls these factories: the core :4410 process never opens the hub store or vault.
import type { HubBootConfig, ISquadHubStore, IVault } from './contracts.js';
import type { HubChildFactories } from './hubChildMain.js';
import { SquadHubStore, type SquadHubStoreOptions } from './hubDb.js';
import { SquadVault, type SquadVaultOptions } from './vault.js';
import { hubThumbnail } from './hubThumbnail.js';
import { resolveFfmpegBinary, resolveFfprobeBinary } from '../services/binaryResolver.js';

export interface HubChildWiringOptions {
  store?: Partial<Omit<SquadHubStoreOptions, 'dbPath'>>;
  vault?: Partial<Omit<SquadVaultOptions, 'rootDir'>>;
}

export function createHubChildFactories(opts: HubChildWiringOptions = {}): HubChildFactories {
  return {
    openStore(config: HubBootConfig): ISquadHubStore {
      return new SquadHubStore({
        dbPath: config.dbPath,
        hubName: config.hubName,
        maxVaultBytes: config.maxVaultBytes,
        ...opts.store,
      });
    },
    openVault(config: HubBootConfig, _store: ISquadHubStore): IVault {
      const ffmpegPath = resolveFfmpegBinary();
      return new SquadVault({
        rootDir: config.vaultDir,
        maxVaultBytes: config.maxVaultBytes,
        ffmpegPath,
        ffprobePath: resolveFfprobeBinary(),
        thumbnailer: (file) => hubThumbnail(ffmpegPath, file),
        ...opts.vault,
      });
    },
  };
}

/** Production factories (the bundled ffprobe/ffmpeg, else the ones on PATH). */
export const hubChildFactories: HubChildFactories = createHubChildFactories();
