// @ts-strict-ignore
// Copyright (c) 2026 FlyByWire Simulations
// SPDX-License-Identifier: GPL-3.0

import { GenericDataListenerSync } from '../../../shared/src/GenericDataListenerSync';
import { EFB_REPLACE_STATE, replaceEfbState, RootState, store } from './Store/store';

const REMOTE_FLYPAD_SYNC_TOPIC = 'FBW_REMOTE_FLYPAD_SYNC';
const SNAPSHOT_INTERVAL_MS = 1_000;

type DispatchableAction = {
  type: string;
  payload?: unknown;
  meta?: Record<string, unknown>;
  error?: unknown;
};

type RemoteFlypadSyncMessage =
  | {
      kind: 'snapshotRequest';
      instanceId: string;
      role: 'mirror' | 'authority';
    }
  | {
      kind: 'snapshot';
      instanceId: string;
      role: 'mirror' | 'authority';
      route: string;
      state: RootState;
      updatedAt: number;
    }
  | {
      kind: 'action';
      instanceId: string;
      role: 'mirror' | 'authority';
      action: DispatchableAction;
    }
  | {
      kind: 'route';
      instanceId: string;
      role: 'mirror' | 'authority';
      route: string;
      method: 'push' | 'replace';
    };

class RemoteFlypadLinkController {
  private readonly instanceId = `fbw-remote-link-${Math.random().toString(36).slice(2, 10)}`;

  private readonly isMirror =
    typeof window !== 'undefined' && (window as any).__FBW_REMOTE_MODE === 'linked';

  private sync: GenericDataListenerSync | undefined = undefined;

  private readonly originalDispatch = store.dispatch.bind(store);

  private history: any = undefined;

  private originalHistoryPush: ((path: string, state?: unknown) => void) | undefined = undefined;

  private originalHistoryReplace: ((path: string, state?: unknown) => void) | undefined = undefined;

  private historyPatched = false;

  private currentRoute = '/';

  private installed = false;

  private snapshotInterval: number | undefined = undefined;

  private suppressRouteBroadcast = false;

  private lastSnapshotSignature = '';

  public install(): void {
    if (this.installed) {
      return;
    }

    this.installed = true;
    this.ensureSync();
    (store as any).dispatch = this.dispatch.bind(this);

    if (!this.isMirror) {
      this.snapshotInterval = window.setInterval(() => {
        this.sendSnapshot();
      }, SNAPSHOT_INTERVAL_MS);
    }
  }

  public attachHistory(history: any, route: string): void {
    this.history = history;
    this.currentRoute = route;

    if (this.isMirror && !this.historyPatched) {
      this.patchMirrorHistory();
    }

    if (this.isMirror) {
      this.requestSnapshot();
    } else {
      this.sendSnapshot();
    }
  }

  public updateRoute(route: string): void {
    if (!route || route === this.currentRoute) {
      return;
    }

    this.currentRoute = route;

    if (this.suppressRouteBroadcast) {
      this.suppressRouteBroadcast = false;
      return;
    }

    this.sendMessage({
      kind: 'route',
      instanceId: this.instanceId,
      role: this.isMirror ? 'mirror' : 'authority',
      route,
      method: 'replace',
    });

    if (!this.isMirror) {
      this.sendSnapshot();
    }
  }

  public requestSnapshot(): void {
    if (!this.isMirror) {
      return;
    }

    this.sendMessage({
      kind: 'snapshotRequest',
      instanceId: this.instanceId,
      role: 'mirror',
    });
  }

  private dispatch(action: unknown): unknown {
    if (!this.isPlainAction(action)) {
      return this.originalDispatch(action);
    }

    if (action.type.startsWith('@@')) {
      return this.originalDispatch(action);
    }

    if (this.isMirror && action.type !== EFB_REPLACE_STATE && action.meta?.__fbwRemoteOrigin !== 'authority') {
      this.sendMessage({
        kind: 'action',
        instanceId: this.instanceId,
        role: 'mirror',
        action: this.serializeAction(action),
      });

      return action;
    }

    const result = this.originalDispatch(action);

    if (!this.isMirror && action.type !== EFB_REPLACE_STATE && action.meta?.__fbwRemoteOrigin !== 'mirror') {
      this.sendMessage({
        kind: 'action',
        instanceId: this.instanceId,
        role: 'authority',
        action: this.serializeAction(action),
      });
    }

    if (!this.isMirror) {
      this.sendSnapshot();
    }

    return result;
  }

  private handleMessage(message: RemoteFlypadSyncMessage): void {
    if (!message || message.instanceId === this.instanceId) {
      return;
    }

    switch (message.kind) {
      case 'snapshotRequest':
        if (!this.isMirror) {
          this.sendSnapshot();
        }
        break;

      case 'snapshot':
        if (this.isMirror && message.role === 'authority') {
          this.applySnapshot(message);
        }
        break;

      case 'action':
        if (this.isMirror && message.role === 'authority') {
          this.originalDispatch({
            ...message.action,
            meta: {
              ...(message.action.meta ?? {}),
              __fbwRemoteOrigin: 'authority',
            },
          });
        } else if (!this.isMirror && message.role === 'mirror') {
          this.originalDispatch({
            ...message.action,
            meta: {
              ...(message.action.meta ?? {}),
              __fbwRemoteOrigin: 'mirror',
            },
          });
          this.sendSnapshot();
        }
        break;

      case 'route':
        if (this.isMirror && message.role === 'authority') {
          this.applyRemoteRoute(message.route, message.method);
        } else if (!this.isMirror && message.role === 'mirror') {
          this.applyRemoteRoute(message.route, message.method);
          this.sendSnapshot();
        }
        break;

      default:
        break;
    }
  }

  private applySnapshot(message: Extract<RemoteFlypadSyncMessage, { kind: 'snapshot' }>): void {
    const signature = `${message.updatedAt}:${message.route}`;

    if (signature === this.lastSnapshotSignature) {
      return;
    }

    this.lastSnapshotSignature = signature;
    this.originalDispatch(replaceEfbState(message.state));
    this.applyRemoteRoute(message.route, 'replace');
  }

  private applyRemoteRoute(route: string, method: 'push' | 'replace'): void {
    if (!this.history || !route || route === this.currentRoute) {
      this.currentRoute = route || this.currentRoute;
      return;
    }

    this.suppressRouteBroadcast = true;
    this.currentRoute = route;

    if (method === 'push' && typeof this.getHistoryPush() === 'function') {
      this.getHistoryPush()?.(route);
      return;
    }

    if (typeof this.getHistoryReplace() === 'function') {
      this.getHistoryReplace()?.(route);
    }
  }

  private sendSnapshot(): void {
    if (this.isMirror || !this.history) {
      return;
    }

    this.sendMessage({
      kind: 'snapshot',
      instanceId: this.instanceId,
      role: 'authority',
      route: this.currentRoute,
      state: this.serializeState(store.getState() as RootState),
      updatedAt: Date.now(),
    });
  }

  private sendMessage(message: RemoteFlypadSyncMessage): void {
    this.ensureSync().sendEvent(REMOTE_FLYPAD_SYNC_TOPIC, message);
  }

  private ensureSync(): GenericDataListenerSync {
    if (!this.sync) {
      this.sync = new GenericDataListenerSync(
        (_topic, syncMessage) => this.handleMessage(syncMessage as RemoteFlypadSyncMessage),
        REMOTE_FLYPAD_SYNC_TOPIC,
      );
    }

    return this.sync;
  }

  private isPlainAction(action: unknown): action is DispatchableAction {
    return Boolean(
      action &&
        typeof action === 'object' &&
        !Array.isArray(action) &&
        typeof (action as DispatchableAction).type === 'string' &&
        !(action instanceof Error),
    );
  }

  private serializeAction(action: DispatchableAction): DispatchableAction {
    return JSON.parse(JSON.stringify(action)) as DispatchableAction;
  }

  private serializeState(state: RootState): RootState {
    return JSON.parse(JSON.stringify(state)) as RootState;
  }

  private patchMirrorHistory(): void {
    if (!this.history || this.historyPatched) {
      return;
    }

    this.originalHistoryPush =
      typeof this.history.push === 'function' ? this.history.push.bind(this.history) : undefined;
    this.originalHistoryReplace =
      typeof this.history.replace === 'function' ? this.history.replace.bind(this.history) : undefined;

    this.history.push = (path: string, _state?: unknown) => {
      if (typeof path === 'string') {
        this.sendMessage({
          kind: 'route',
          instanceId: this.instanceId,
          role: 'mirror',
          route: path,
          method: 'push',
        });
      }
    };

    this.history.replace = (path: string, _state?: unknown) => {
      if (typeof path === 'string') {
        this.sendMessage({
          kind: 'route',
          instanceId: this.instanceId,
          role: 'mirror',
          route: path,
          method: 'replace',
        });
      }
    };

    this.historyPatched = true;
  }

  private getHistoryPush(): ((path: string, state?: unknown) => void) | undefined {
    return this.originalHistoryPush ?? this.history?.push?.bind(this.history);
  }

  private getHistoryReplace(): ((path: string, state?: unknown) => void) | undefined {
    return this.originalHistoryReplace ?? this.history?.replace?.bind(this.history);
  }
}

const controller = new RemoteFlypadLinkController();

export const installRemoteFlypadLink = (): void => {
  controller.install();
};

export const attachRemoteFlypadHistory = (history: any, route: string): void => {
  controller.attachHistory(history, route);
};

export const updateRemoteFlypadRoute = (route: string): void => {
  controller.updateRoute(route);
};

export const requestRemoteFlypadSnapshot = (): void => {
  controller.requestSnapshot();
};

export const isRemoteFlypadMirror = (): boolean =>
  typeof window !== 'undefined' && (window as any).__FBW_REMOTE_MODE === 'linked';
