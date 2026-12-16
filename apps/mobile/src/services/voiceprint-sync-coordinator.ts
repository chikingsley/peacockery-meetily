/**
 * Generation- and target-key-isolated coordinator for Cloud Voiceprints sync.
 * Replaces any drop-on-busy `inFlight` flag: if credentials (`ownerScope`) or
 * `namespace` change while a sync is in flight, the stale response is discarded
 * on return and a fresh sync for the new `(ownerScope, namespace)` runs
 * immediately.
 */

import type { VoiceApiClient } from "@peacockery-meetily/shared";

import type { SyncCloudVoiceprintsResult } from "./voiceprints-core";

export interface SyncTargetInfo {
  ownerScope: string;
  namespace: string;
  targetKey: string;
  generation: number;
}

export interface SyncRequestInput {
  client: VoiceApiClient;
  namespace: string;
  forceFull?: boolean;
  shouldContinue?: () => boolean;
}

export interface SyncRunContext {
  target: SyncTargetInfo;
  shouldContinue: () => boolean;
}

export interface VoiceprintSyncCoordinatorHooks {
  runSync: (
    request: SyncRequestInput,
    context: SyncRunContext
  ) => Promise<SyncCloudVoiceprintsResult>;
  onSyncStart?: (target: SyncTargetInfo) => void;
  onPublish: (
    result: SyncCloudVoiceprintsResult,
    target: SyncTargetInfo
  ) => Promise<void> | void;
  onError?: (error: Error, target: SyncTargetInfo) => void;
  onIdle?: () => void;
}

export function makeSyncTargetKey(
  ownerScope: string,
  namespace: string
): string {
  return `${ownerScope}\0${namespace}`;
}

interface QueuedSyncEntry {
  request: SyncRequestInput;
  target: SyncTargetInfo;
  waiters: Array<(result: SyncCloudVoiceprintsResult | null) => void>;
}

export class VoiceprintSyncCoordinator {
  private activeTargetKey = "";
  private activeGeneration = 0;
  private inFlight: {
    target: SyncTargetInfo;
    promise: Promise<SyncCloudVoiceprintsResult | null>;
  } | null = null;
  private queued: QueuedSyncEntry | null = null;

  constructor(private readonly hooks: VoiceprintSyncCoordinatorHooks) {}

  getGeneration(): number {
    return this.activeGeneration;
  }

  getActiveTargetKey(): string {
    return this.activeTargetKey;
  }

  isCurrent(generation: number, targetKey: string): boolean {
    return (
      this.activeGeneration === generation &&
      this.activeTargetKey === targetKey
    );
  }

  /**
   * Update the active `(ownerScope, namespace)` target immediately when
   * credentials or namespace change. Marks any in-flight or queued sync for a
   * previous target as stale so its results are never published.
   */
  setActiveTarget(ownerScope: string, namespace: string): number {
    const nextKey = makeSyncTargetKey(ownerScope, namespace);
    if (nextKey !== this.activeTargetKey) {
      this.activeTargetKey = nextKey;
      this.activeGeneration += 1;
      if (this.queued && this.queued.target.targetKey !== nextKey) {
        const dropped = this.queued;
        this.queued = null;
        for (const resolve of dropped.waiters) {
          resolve(null);
        }
      }
    }
    return this.activeGeneration;
  }

  requestSync(
    request: SyncRequestInput
  ): Promise<SyncCloudVoiceprintsResult | null> {
    const ownerScope = request.client.ownerScope;
    const namespace = request.namespace.trim();
    const targetKey = makeSyncTargetKey(ownerScope, namespace);

    if (targetKey !== this.activeTargetKey) {
      this.activeTargetKey = targetKey;
      this.activeGeneration += 1;
    }

    const generation = this.activeGeneration;
    const target: SyncTargetInfo = {
      ownerScope,
      namespace,
      targetKey,
      generation,
    };

    if (this.inFlight) {
      // Deduplicate concurrent requests for the exact same active target when
      // nothing else is queued and forceFull isn't requested.
      if (
        this.inFlight.target.targetKey === targetKey &&
        this.inFlight.target.generation === generation &&
        !request.forceFull &&
        this.queued === null
      ) {
        return this.inFlight.promise;
      }

      // Coalesce into queued slot; drop any stale waiters from an earlier target.
      if (
        this.queued &&
        (this.queued.target.targetKey !== targetKey ||
          this.queued.target.generation !== generation)
      ) {
        const dropped = this.queued;
        this.queued = null;
        for (const resolve of dropped.waiters) {
          resolve(null);
        }
      }

      return new Promise<SyncCloudVoiceprintsResult | null>((resolve) => {
        if (this.queued) {
          this.queued.request = {
            ...request,
            namespace,
            forceFull: Boolean(
              this.queued.request.forceFull || request.forceFull
            ),
          };
          this.queued.target = target;
          this.queued.waiters.push(resolve);
        } else {
          this.queued = {
            request: { ...request, namespace },
            target,
            waiters: [resolve],
          };
        }
      });
    }

    return this.launch({ ...request, namespace }, target);
  }

  private launch(
    request: SyncRequestInput,
    target: SyncTargetInfo
  ): Promise<SyncCloudVoiceprintsResult | null> {
    const run = (async (): Promise<SyncCloudVoiceprintsResult | null> => {
      const shouldContinue = () =>
        this.isCurrent(target.generation, target.targetKey);

      if (shouldContinue()) {
        this.hooks.onSyncStart?.(target);
      }

      let result: SyncCloudVoiceprintsResult | null = null;
      try {
        if (shouldContinue()) {
          const rawResult = await this.hooks.runSync(
            { ...request, shouldContinue },
            { target, shouldContinue }
          );
          if (shouldContinue()) {
            result = rawResult;
            await this.hooks.onPublish(rawResult, target);
          }
        }
      } catch (err) {
        if (shouldContinue()) {
          const error = err instanceof Error ? err : new Error(String(err));
          this.hooks.onError?.(error, target);
        }
      } finally {
        this.inFlight = null;

        if (this.queued) {
          const next = this.queued;
          this.queued = null;
          if (this.isCurrent(next.target.generation, next.target.targetKey)) {
            const nextPromise = this.launch(next.request, next.target);
            void nextPromise.then((nextRes) => {
              for (const resolve of next.waiters) {
                resolve(nextRes);
              }
            });
          } else {
            for (const resolve of next.waiters) {
              resolve(null);
            }
            this.hooks.onIdle?.();
          }
        } else if (!this.isCurrent(target.generation, target.targetKey)) {
          this.hooks.onIdle?.();
        }
      }

      return result;
    })();

    this.inFlight = { target, promise: run };
    return run;
  }
}
