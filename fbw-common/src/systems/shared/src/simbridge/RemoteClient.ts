// Copyright (c) 2022-2025 FlyByWire Simulations
//
// SPDX-License-Identifier: GPL-3.0

/* eslint-disable no-console */

import { Wait } from '@microsoft/msfs-sdk';
import { fetchWithTimeout } from './common';
import { ClientState, SimBridgeClientState } from './components/ClientState';

const MAX_CONNECTION_ATTEMPTS = 10;
const AIRCRAFT_STATUS_UPDATE_INTERVAL_MS = 5_000;
const DATA_STORAGE_UPDATE_INTERVAL_MS = 1_000;
const FILE_CHUNK_SIZE_BYTES = 1024 * 100;
const GENERIC_DATA_LISTENER_KEY = 'EB_EVENTS';
const PROTOCOL_VERSION = 0;

interface GenericDataListener extends ViewListener.ViewListener {
  onDataReceived(key: string, callback: (data: any) => void): void;
  send(key: string, data: any): void;
}

declare function RegisterGenericDataListener(callback?: () => void): GenericDataListener;

interface SubscriptionDescriptor {
  subscriptionID: string;
  subscriptionGroupID: string;
  fromClientID: string;
  cancel(): void;
}

interface RemoteBridgeMessage {
  type: string;
  fromClientID?: string;
  [key: string]: unknown;
}

interface RemoteViewListenerFirstFrameCall {
  event: string;
  subscriptionID: string;
}

interface RemoteSubscribeToSimVarMessage extends RemoteBridgeMessage {
  type: 'remoteSubscribeToSimVar';
  simVar: string;
  simVarType: 'simVar' | 'globalVar';
  unit: string;
  id: number;
  subscriptionGroupID: string;
  fromClientID: string;
}

interface RemoteRegisterViewListenerMessage extends RemoteBridgeMessage {
  type: 'remoteRegisterViewListener';
  requestID: string;
  subscriptionGroupID: string;
  listenerName: string;
  listenerID: string;
  firstFrameCalls: RemoteViewListenerFirstFrameCall[];
  fromClientID: string;
}

interface RemoteViewListenerOnMessage extends RemoteBridgeMessage {
  type: 'remoteViewListenerOn';
  listenerID: string;
  event: string;
  subscriptionID: string;
  subscriptionGroupID: string;
  fromClientID: string;
}

interface RemoteDownloadFileMessage extends RemoteBridgeMessage {
  type: 'remoteDownloadFile';
  requestID: string;
  fileVfsPath: string;
}

interface RemoteSetSimVarValueMessage extends RemoteBridgeMessage {
  type: 'remoteSetSimVarValue';
  requestID: string;
  name: string;
  unit: string;
  value: unknown;
}

interface RemoteSetDataStorageKeyMessage extends RemoteBridgeMessage {
  type: 'remoteSetDataStorageKey';
  key: string;
  value: string;
}

interface RemoteRegisterGenericDataListenerMessage extends RemoteBridgeMessage {
  type: 'remoteRegisterGenericDataListener';
  subscriptionGroupID: string;
  fromClientID: string;
}

interface RemoteSendGenericDataMessage extends RemoteBridgeMessage {
  type: 'remoteSendGenericData';
  subscriptionGroupID: string;
  key: string;
  data: unknown;
  fromClientID: string;
}

export interface RemoteInstrumentGaugeBundle {
  js: string;
  css?: string;
}

export interface RemoteInstrumentGaugeMetadata {
  name: string;
  bundles: RemoteInstrumentGaugeBundle;
}

export interface RemoteInstrumentMetadata {
  instrumentID: string;
  dimensions?: {
    width: number;
    height: number;
  };
  gauges: RemoteInstrumentGaugeMetadata[];
}

interface InstrumentsMetadataFile {
  protocolVersion: number;
  data: RemoteInstrumentMetadata[];
}

export interface RemoteClientOptions {
  websocketUrl: () => string;
  clientName: string;
  airframeName: string;
  instrumentsMetadataFile: string;
  fileDownloadBasePath: string;
}

/**
 * Connects the in-sim aircraft to the SimBridge remote-app websocket.
 */
export class RemoteClient {
  private ws: WebSocket | null = null;

  private readonly websocketUrl: () => string;

  private readonly airframeName: string;

  private readonly clientName: string;

  private readonly fileDownloadBasePath: string;

  private readonly clientID = RemoteClient.generateID();

  private readonly dataStoragePrefix = process.env.AIRCRAFT_PROJECT_PREFIX?.toUpperCase() ?? 'UNK';

  private readonly excludedDataStorageKeys = new Set([`${this.dataStoragePrefix}_NAVIGRAPH_REFRESH_TOKEN`]);

  private lastDataStorageSnapshot: Record<string, string> = {};

  private lastDataStorageSyncTime = 0;

  private instruments: RemoteInstrumentMetadata[] = [];

  private instrumentsLoaded = false;

  private connectionAttemptCount = 0;

  private reconnectTimeout: number | null = null;

  private readonly simVarSubscriptions: RemoteSubscribeToSimVarMessage[] = [];

  private simVarValueCache: Record<number, unknown> = {};

  private readonly viewListeners = new Map<string, ViewListener.ViewListener>();

  private readonly genericDataListeners = new Map<string, GenericDataListener>();

  private aircraftStatusUpdateInterval: number | null = null;

  private readonly subscriptions: SubscriptionDescriptor[] = [];

  private shouldReconnect = false;

  private lastSimBridgeState = ClientState.getInstance().getSimBridgeClientState();

  constructor(options: RemoteClientOptions) {
    this.websocketUrl = options.websocketUrl;
    this.airframeName = options.airframeName;
    this.clientName = options.clientName;
    this.fileDownloadBasePath = options.fileDownloadBasePath;

    void this.fetchInstrumentsMetadata(options.instrumentsMetadataFile)
      .then((metadata) => {
        this.instruments = metadata;
      })
      .catch((error) => {
        console.error('[RemoteClient] Failed to fetch instrument metadata:', error);
      })
      .finally(() => {
        this.instrumentsLoaded = true;
      });
  }

  public update(): void {
    const simBridgeState = ClientState.getInstance().getSimBridgeClientState();

    if (simBridgeState !== this.lastSimBridgeState) {
      if (simBridgeState !== SimBridgeClientState.CONNECTED) {
        this.connectionAttemptCount = 0;
        this.closeSocket(false);
      }

      this.lastSimBridgeState = simBridgeState;
    }

    if (simBridgeState === SimBridgeClientState.CONNECTED && this.ws === null && this.reconnectTimeout === null) {
      this.attemptConnect();
    }

    if (this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }

    const now = Date.now();

    if (now - this.lastDataStorageSyncTime >= DATA_STORAGE_UPDATE_INTERVAL_MS) {
      this.lastDataStorageSyncTime = now;
      this.syncDataStorage();
    }

    const changedValues: [number, unknown][] = [];

    for (const simVar of this.simVarSubscriptions) {
      const value =
        simVar.simVarType === 'simVar'
          ? SimVar.GetSimVarValue(simVar.simVar, simVar.unit)
          : SimVar.GetGlobalVarValue(simVar.simVar, simVar.unit);

      if (value !== this.simVarValueCache[simVar.id]) {
        changedValues.push([simVar.id, value]);
        this.simVarValueCache[simVar.id] = value;
      }
    }

    if (changedValues.length > 0) {
      this.sendMessage({
        type: 'aircraftSendSimVarValues',
        values: changedValues,
        fromClientID: this.clientID,
      });
    }
  }

  private attemptConnect(): void {
    this.clearReconnectTimeout();

    if (this.ws !== null) {
      return;
    }

    const simBridgeState = ClientState.getInstance().getSimBridgeClientState();

    if (simBridgeState !== SimBridgeClientState.CONNECTED) {
      return;
    }

    if (this.connectionAttemptCount >= MAX_CONNECTION_ATTEMPTS) {
      return;
    }

    this.connectionAttemptCount++;
    this.shouldReconnect = true;

    const url = this.websocketUrl();
    console.log(`[RemoteClient] Attempting websocket connection to ${url}. Attempt #${this.connectionAttemptCount}`);

    const ws = new WebSocket(url);
    this.ws = ws;

    ws.addEventListener('open', () => this.onOpened(ws));
    ws.addEventListener('message', (event) => this.onMessage(event.data));
    ws.addEventListener('close', () => this.onClosed(ws));
    ws.addEventListener('error', () => {
      console.error('[RemoteClient] WebSocket connection error');
    });
  }

  private onOpened(ws: WebSocket): void {
    if (ws !== this.ws) {
      return;
    }

    this.connectionAttemptCount = 0;
  }

  private onClosed(ws: WebSocket): void {
    if (ws === this.ws) {
      this.ws = null;
      this.cleanupSession();
    }

    if (this.shouldReconnect && ClientState.getInstance().getSimBridgeClientState() === SimBridgeClientState.CONNECTED) {
      this.scheduleConnectionAttempt();
    }
  }

  private onMessage(message: string | ArrayBufferLike | Blob | ArrayBufferView): void {
    if (typeof message !== 'string') {
      return;
    }

    const msg = JSON.parse(message) as RemoteBridgeMessage;

    switch (msg.type) {
      case 'protocolGatewayIntroductionMessage':
        if (typeof msg.minProtocolVersion === 'number' && msg.minProtocolVersion > PROTOCOL_VERSION) {
          console.error('[RemoteClient] Gateway requires a newer remote protocol. Disconnecting.');
          this.closeSocket(false);
          break;
        }

        if (typeof msg.maxProtocolVersion === 'number' && msg.maxProtocolVersion < PROTOCOL_VERSION) {
          console.error('[RemoteClient] Gateway remote protocol is too old. Disconnecting.');
          this.closeSocket(false);
          break;
        }

        this.sendMessage(this.createSigninMessage());
        this.sendMessage(this.createAircraftStatusMessage());
        this.startAircraftStatusUpdates();
        break;

      case 'remoteRequestAircraftSignin':
        this.sendMessage(this.createSigninMessage());
        this.sendMessage(this.createAircraftStatusMessage());
        this.startAircraftStatusUpdates();
        break;

      case 'remoteDownloadFile': {
        const downloadMessage = msg as RemoteDownloadFileMessage;

        if (!downloadMessage.fileVfsPath.startsWith(this.fileDownloadBasePath) || downloadMessage.fileVfsPath.includes('..')) {
          console.error(`[RemoteClient] Refused file download request for '${downloadMessage.fileVfsPath}'`);
          break;
        }

        void this.sendFile(downloadMessage.requestID, downloadMessage.fileVfsPath);
        break;
      }

      case 'remoteEnumerateInstruments':
        void this.sendAvailableInstruments();
        break;

      case 'remoteSubscribeToSimVar':
        this.addSimVarSubscription(msg as RemoteSubscribeToSimVarMessage);
        break;

      case 'remoteRequestDataStorage':
        this.sendDataStorage();
        break;

      case 'remoteSetDataStorageKey': {
        const setDataStorageKeyMessage = msg as RemoteSetDataStorageKeyMessage;

        this.setDataStorageKey(setDataStorageKeyMessage.key, setDataStorageKeyMessage.value);
        break;
      }

      case 'remoteRegisterGenericDataListener':
        this.registerGenericDataListener(msg as RemoteRegisterGenericDataListenerMessage);
        break;

      case 'remoteSendGenericData':
        this.sendGenericData(msg as RemoteSendGenericDataMessage);
        break;

      case 'remoteSetSimVarValue':
        void this.setSimVarValue(msg as RemoteSetSimVarValueMessage);
        break;

      case 'remoteRegisterViewListener':
        this.registerViewListener(msg as RemoteRegisterViewListenerMessage);
        break;

      case 'remoteViewListenerOn':
        this.registerViewListenerEvent(msg as RemoteViewListenerOnMessage);
        break;

      case 'remoteSubscriptionGroupCancel':
        if (typeof msg.subscriptionGroupID === 'string') {
          this.clearSubscriptions({ subscriptionGroupID: msg.subscriptionGroupID });
        }
        break;

      case 'remoteSubscriptionCancel':
        if (typeof msg.subscriptionID === 'string') {
          this.clearSubscriptions({ subscriptionID: msg.subscriptionID });
        }
        break;

      case 'remoteClientDisconnect':
        if (typeof msg.clientID === 'string') {
          this.clearSubscriptions({ fromClientID: msg.clientID });
        }
        break;

      case 'protocolHeartbeat':
        break;

      default:
        console.warn(`[RemoteClient] Ignoring unsupported message type '${msg.type}'`);
    }
  }

  private addSimVarSubscription(subscription: RemoteSubscribeToSimVarMessage): void {
    this.simVarSubscriptions.push(subscription);
    this.subscriptions.push({
      subscriptionID: '',
      subscriptionGroupID: subscription.subscriptionGroupID,
      fromClientID: subscription.fromClientID,
      cancel: () => {
        const index = this.simVarSubscriptions.indexOf(subscription);

        if (index !== -1) {
          this.simVarSubscriptions.splice(index, 1);
        }

        delete this.simVarValueCache[subscription.id];
      },
    });
  }

  private async sendAvailableInstruments(): Promise<void> {
    try {
      await Wait.awaitCondition(() => this.instrumentsLoaded, 100, 10_000);
    } catch {
      console.warn('[RemoteClient] Timed out waiting for remote instrument metadata, sending current snapshot.');
    }

    this.sendMessage({
      type: 'aircraftSendInstruments',
      instruments: this.instruments,
      fromClientID: this.clientID,
    });
  }

  private sendDataStorage(): void {
    const values = this.collectDataStorage();
    this.lastDataStorageSnapshot = values;

    this.sendMessage({
      type: 'aircraftSendDataStorage',
      values,
      fromClientID: this.clientID,
    });
  }

  private setDataStorageKey(key: string, value: string): void {
    if (!key.startsWith(`${this.dataStoragePrefix}_`) || this.excludedDataStorageKeys.has(key)) {
      return;
    }

    SetStoredData(key, value);
    this.syncDataStorage();
  }

  private async setSimVarValue(message: RemoteSetSimVarValueMessage): Promise<void> {
    try {
      await Promise.resolve(SimVar.SetSimVarValue(message.name, message.unit, message.value));
      this.sendAsyncOperationResponse(message.requestID, true);
    } catch {
      this.sendAsyncOperationResponse(message.requestID, false);
    }
  }

  private registerViewListener(message: RemoteRegisterViewListenerMessage): void {
    const listener = RegisterViewListener(message.listenerName);

    this.viewListeners.set(message.listenerID, listener);
    this.subscriptions.push({
      subscriptionID: '',
      subscriptionGroupID: message.subscriptionGroupID,
      fromClientID: message.fromClientID,
      cancel: () => {
        listener.unregister();
        this.viewListeners.delete(message.listenerID);
      },
    });

    for (const call of message.firstFrameCalls) {
      const handler = (...data: unknown[]) => {
        this.sendMessage({
          type: 'aircraftEventNotification',
          subscriptionID: call.subscriptionID,
          data,
          fromClientID: this.clientID,
        });
      };

      listener.on(call.event, handler);

      this.subscriptions.push({
        subscriptionID: call.subscriptionID,
        subscriptionGroupID: message.subscriptionGroupID,
        fromClientID: message.fromClientID,
        cancel: () => {
          listener.off(call.event, handler);
        },
      });
    }

    this.sendAsyncOperationResponse(message.requestID, true);
  }

  private registerViewListenerEvent(message: RemoteViewListenerOnMessage): void {
    const listener = this.viewListeners.get(message.listenerID);

    if (!listener) {
      console.error(`[RemoteClient] Received event subscription for unknown listener '${message.listenerID}'`);
      return;
    }

    const handler = (...data: unknown[]) => {
      this.sendMessage({
        type: 'aircraftEventNotification',
        subscriptionID: message.subscriptionID,
        data,
        fromClientID: this.clientID,
      });
    };

    listener.on(message.event, handler);

    this.subscriptions.push({
      subscriptionID: message.subscriptionID,
      subscriptionGroupID: message.subscriptionGroupID,
      fromClientID: message.fromClientID,
      cancel: () => {
        listener.off(message.event, handler);
      },
    });
  }

  private registerGenericDataListener(message: RemoteRegisterGenericDataListenerMessage): void {
    if (this.genericDataListeners.has(message.subscriptionGroupID)) {
      return;
    }

    const listener = RegisterGenericDataListener(() => {
      listener.onDataReceived(GENERIC_DATA_LISTENER_KEY, (data) => {
        this.sendMessage({
          type: 'aircraftGenericData',
          key: GENERIC_DATA_LISTENER_KEY,
          data,
          subscriptionGroupID: message.subscriptionGroupID,
          fromClientID: this.clientID,
        });
      });
    });

    this.genericDataListeners.set(message.subscriptionGroupID, listener);
    this.subscriptions.push({
      subscriptionID: '',
      subscriptionGroupID: message.subscriptionGroupID,
      fromClientID: message.fromClientID,
      cancel: () => {
        listener.unregister();
        this.genericDataListeners.delete(message.subscriptionGroupID);
      },
    });
  }

  private sendGenericData(message: RemoteSendGenericDataMessage): void {
    if (typeof message.key !== 'string') {
      return;
    }

    if (!this.genericDataListeners.has(message.subscriptionGroupID)) {
      this.registerGenericDataListener({
        type: 'remoteRegisterGenericDataListener',
        subscriptionGroupID: message.subscriptionGroupID,
        fromClientID: message.fromClientID,
      });
    }

    this.genericDataListeners.get(message.subscriptionGroupID)?.send(message.key, message.data);
  }

  private clearSubscriptions(criteria: {
    subscriptionGroupID?: string;
    subscriptionID?: string;
    fromClientID?: string;
    all?: boolean;
  }): number {
    let cleared = 0;

    for (let index = this.subscriptions.length - 1; index >= 0; index--) {
      const subscription = this.subscriptions[index];
      const matches =
        criteria.all === true ||
        (criteria.subscriptionGroupID !== undefined && subscription.subscriptionGroupID === criteria.subscriptionGroupID) ||
        (criteria.subscriptionID !== undefined && subscription.subscriptionID === criteria.subscriptionID) ||
        (criteria.fromClientID !== undefined && subscription.fromClientID === criteria.fromClientID);

      if (!matches) {
        continue;
      }

      subscription.cancel();
      this.subscriptions.splice(index, 1);
      cleared++;
    }

    return cleared;
  }

  private cleanupSession(): void {
    this.stopAircraftStatusUpdates();
    this.clearSubscriptions({ all: true });
    this.lastDataStorageSnapshot = {};
    this.lastDataStorageSyncTime = 0;

    for (const listener of this.viewListeners.values()) {
      listener.unregister();
    }

    this.viewListeners.clear();
    this.genericDataListeners.clear();
    this.simVarSubscriptions.length = 0;
    this.simVarValueCache = {};
  }

  private closeSocket(reconnect: boolean): void {
    this.shouldReconnect = reconnect;
    this.clearReconnectTimeout();

    const ws = this.ws;

    if (ws === null) {
      this.cleanupSession();
      return;
    }

    this.ws = null;
    this.cleanupSession();

    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  }

  private sendMessage(message: RemoteBridgeMessage): void {
    if (this.ws?.readyState !== WebSocket.OPEN) {
      return;
    }

    this.ws.send(JSON.stringify(message));
  }

  private sendAsyncOperationResponse(requestID: string, successful: boolean): void {
    this.sendMessage({
      type: 'aircraftAsyncOperationResponse',
      requestID,
      successful,
      result: undefined,
      fromClientID: this.clientID,
    });
  }

  private startAircraftStatusUpdates(): void {
    this.stopAircraftStatusUpdates();

    this.aircraftStatusUpdateInterval = window.setInterval(() => {
      this.sendMessage(this.createAircraftStatusMessage());
    }, AIRCRAFT_STATUS_UPDATE_INTERVAL_MS);
  }

  private stopAircraftStatusUpdates(): void {
    if (this.aircraftStatusUpdateInterval !== null) {
      clearInterval(this.aircraftStatusUpdateInterval);
      this.aircraftStatusUpdateInterval = null;
    }
  }

  private scheduleConnectionAttempt(): void {
    if (this.reconnectTimeout !== null || this.connectionAttemptCount >= MAX_CONNECTION_ATTEMPTS) {
      return;
    }

    this.reconnectTimeout = window.setTimeout(() => {
      this.reconnectTimeout = null;
      this.attemptConnect();
    }, 3_000);
  }

  private clearReconnectTimeout(): void {
    if (this.reconnectTimeout !== null) {
      clearTimeout(this.reconnectTimeout);
      this.reconnectTimeout = null;
    }
  }

  private createSigninMessage(): RemoteBridgeMessage {
    return {
      type: 'aircraftSignin',
      clientName: this.clientName,
      fromClientID: this.clientID,
    };
  }

  private createAircraftStatusMessage(): RemoteBridgeMessage {
    return {
      type: 'aircraftStatus',
      simUtcTime: 0,
      simLocaltime: 0,
      airframe: {
        name: this.airframeName,
        livery: 'FBW',
      },
      flightPlanInfo: {
        callsign: '',
        origin: '',
        dest: '',
        altn: '',
        progress: 0,
      },
      aircraftState: {
        heading: SimVar.GetSimVarValue('PLANE HEADING DEGREES MAGNETIC', 'Degrees'),
        headingIsTrue: false,
        tas: SimVar.GetSimVarValue('AIRSPEED TRUE', 'knots'),
        altitude: SimVar.GetSimVarValue('PLANE ALTITUDE', 'feet'),
      },
      fromClientID: this.clientID,
    };
  }

  private collectDataStorage(): Record<string, string> {
    const dataStorage = GetDataStorage();
    const data = dataStorage ? dataStorage.searchData(this.dataStoragePrefix) ?? [] : [];
    const values: Record<string, string> = {};

    for (const item of data) {
      if (this.excludedDataStorageKeys.has(item.key)) {
        continue;
      }

      values[item.key] = item.data;
    }

    return values;
  }

  private syncDataStorage(): void {
    const values = this.collectDataStorage();

    if (RemoteClient.areDataStorageSnapshotsEqual(values, this.lastDataStorageSnapshot)) {
      return;
    }

    this.lastDataStorageSnapshot = values;
    this.sendMessage({
      type: 'aircraftSendDataStorage',
      values,
      fromClientID: this.clientID,
    });
  }

  private async sendFile(requestID: string, filePath: string): Promise<void> {
    try {
      const response = await fetchWithTimeout(filePath, undefined, 10_000);

      if (!response.ok) {
        throw new Error(`Unexpected response ${response.status}`);
      }

      const data = new Uint8Array(await response.arrayBuffer());
      const chunkCount = Math.ceil(data.byteLength / FILE_CHUNK_SIZE_BYTES);

      for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex++) {
        const start = chunkIndex * FILE_CHUNK_SIZE_BYTES;
        const end = Math.min(data.byteLength, start + FILE_CHUNK_SIZE_BYTES);
        const chunk = data.slice(start, end);

        this.sendMessage({
          type: 'aircraftSendFileChunk',
          requestID,
          data: RemoteClient.encodeBase64(chunk),
          chunkCount,
          chunkIndex,
          totalSizeBytes: data.byteLength,
          fromClientID: this.clientID,
        });
      }
    } catch (error) {
      console.error(`[RemoteClient] Failed to send file '${filePath}':`, error);
    }
  }

  private async fetchInstrumentsMetadata(filePath: string): Promise<RemoteInstrumentMetadata[]> {
    const response = await fetchWithTimeout(filePath, undefined, 10_000);

    if (!response.ok) {
      return [];
    }

    const json = (await response.json()) as InstrumentsMetadataFile;

    if (json.protocolVersion !== PROTOCOL_VERSION) {
      console.warn(
        `[RemoteClient] Instrument metadata protocol version ${json.protocolVersion} does not match ${PROTOCOL_VERSION}.`,
      );
      return [];
    }

    return Array.isArray(json.data) ? json.data : [];
  }

  private static encodeBase64(data: Uint8Array): string {
    let binary = '';
    const step = 0x8000;

    for (let index = 0; index < data.length; index += step) {
      binary += String.fromCharCode(...data.subarray(index, index + step));
    }

    return btoa(binary);
  }

  private static generateID(): string {
    const template = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx';

    return template.replace(/[xy]/g, (character) => {
      const random = Math.floor(Math.random() * 16);
      const value = character === 'x' ? random : (random & 0x3) | 0x8;

      return value.toString(16);
    });
  }

  private static areDataStorageSnapshotsEqual(
    a: Record<string, string>,
    b: Record<string, string>,
  ): boolean {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);

    if (aKeys.length !== bKeys.length) {
      return false;
    }

    return aKeys.every((key) => a[key] === b[key]);
  }
}
