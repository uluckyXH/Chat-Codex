import { createRequire } from "node:module";
import { DEFAULT_FEISHU_DOMAIN } from "./feishu-message.js";
import type {
  FeishuCredentials,
  FeishuEventDispatcher,
  FeishuSdkClient,
  FeishuTransportFactory,
  FeishuWsCallbacks,
  FeishuWsClient,
} from "./feishu-types.js";

type Sdk = typeof import("@larksuiteoapi/node-sdk");
type Credentials = Required<Pick<FeishuCredentials, "appId" | "appSecret">> & FeishuCredentials;

const SILENT_FEISHU_SDK_LOGGER = {
  fatal: () => undefined,
  error: () => undefined,
  warn: () => undefined,
  info: () => undefined,
  debug: () => undefined,
  trace: () => undefined,
};

// Only the default transport needs the bundled CommonJS SDK. Node caches a
// successful load, while each adapter keeps its own client and credentials.
const requireSdk = createRequire(import.meta.url);
function feishuSdk(): Sdk {
  return requireSdk("@larksuiteoapi/node-sdk");
}

export class DefaultFeishuTransportFactory implements FeishuTransportFactory {
  createClient(credentials: Credentials): FeishuSdkClient {
    const { Client, AppType, LoggerLevel, Domain } = feishuSdk();
    return new Client({
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      appType: AppType.SelfBuild,
      domain: resolveSdkDomain(credentials.domain, Domain),
      logger: SILENT_FEISHU_SDK_LOGGER,
      loggerLevel: LoggerLevel.error,
    }) as unknown as FeishuSdkClient;
  }

  createDispatcher(credentials: FeishuCredentials): FeishuEventDispatcher {
    const { EventDispatcher, LoggerLevel } = feishuSdk();
    return new EventDispatcher({
      verificationToken: credentials.verificationToken ?? "",
      encryptKey: credentials.encryptKey ?? "",
      logger: SILENT_FEISHU_SDK_LOGGER,
      loggerLevel: LoggerLevel.error,
    }) as unknown as FeishuEventDispatcher;
  }

  createWsClient(
    credentials: Credentials,
    callbacks: FeishuWsCallbacks,
  ): FeishuWsClient {
    const { WSClient, LoggerLevel, Domain } = feishuSdk();
    return new WSClient({
      appId: credentials.appId,
      appSecret: credentials.appSecret,
      domain: resolveSdkDomain(credentials.domain, Domain),
      logger: SILENT_FEISHU_SDK_LOGGER,
      loggerLevel: LoggerLevel.error,
      autoReconnect: true,
      source: "codex-wechat-middleware",
      onReady: callbacks.onReady,
      onError: callbacks.onError,
      onReconnecting: callbacks.onReconnecting,
      onReconnected: callbacks.onReconnected,
      handshakeTimeoutMs: 30_000,
      wsConfig: { pingTimeout: 10 },
    }) as unknown as FeishuWsClient;
  }
}

function resolveSdkDomain(domain: string | undefined, Domain: Sdk["Domain"]) {
  const normalized = (domain ?? DEFAULT_FEISHU_DOMAIN).trim().toLowerCase();
  if (normalized === "feishu") return Domain.Feishu;
  if (normalized === "lark") return Domain.Lark;
  return domain ?? DEFAULT_FEISHU_DOMAIN;
}
