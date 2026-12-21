/** What every route module receives: settings and the injectable services (real in production, fakes in tests). */
import type { Config } from "./config.js";
import type { AgentKeystore } from "./lib/agent-keystore.js";
import type { Cache } from "./lib/cache.js";
import type { FetchLike } from "./lib/fetcher.js";
import type { ImageFetcher, SeenImages } from "./lib/image-guard.js";
import type { Store } from "./lib/store.js";

export type Ctx = {
  config: Config;
  fetch: FetchLike;
  cache: Cache;
  /** Redis (durable). Used by the agent keystore; unavailable while Redis is down. */
  store: Store;
  /** Redis, or process memory while Redis is down. Used for nonces and fresh-auth marks. */
  authStore: Store;
  keystore: AgentKeystore;
  fetchImage: ImageFetcher;
  seenImages: SeenImages;
  now: () => number;
};
