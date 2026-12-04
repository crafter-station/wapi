/**
 * Object storage behind a narrow interface.
 *
 * PLAN.md §7 puts media on UploadX rather than a local volume, deliberately the *opposite*
 * call from Postgres: `baileys_auth` is a hot write path inside the send/receive loop, where
 * an external hop is a liability, whereas media is occasional, large and read-heavy. Pushing
 * it out keeps `api` genuinely stateless and takes egress off the box.
 *
 * The interface exists because the SDK is not the contract. Note the one-hour promise of
 * `decrypt-media` is NOT kept here: that URL must live on the API's own hostname, so its expiry
 * is a signature we mint (`signMediaLink`) and the media route enforces. `signedUrl` is now only
 * an internal, short-lived handle used to read bytes back out of the store.
 */

export type StoredObject = { key: string; url: string };

export interface Storage {
  /** Store bytes and return a stable key plus a directly usable URL. */
  put(args: { name: string; data: Buffer; contentType: string }): Promise<StoredObject>;
  /** A short-lived internal handle for reading an object back. Never handed to a caller. */
  signedUrl(key: string, ttlSeconds: number): Promise<string>;
  delete(keys: string[]): Promise<void>;
}

/** Their documented cap. Enforced before we ever buffer the whole body. */
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024;

/**
 * UploadX-backed storage.
 *
 * Hosted mode: `UploadxAPI.create()` reads `UPLOADX_TOKEN` and `UPLOADX_URL`. Since SDK 0.4.0
 * it never holds storage credentials: every upload and every signed URL is a request to the
 * dashboard (`POST /api/storage`, 30 s timeout), which presigns against S3 or MinIO, whichever
 * holds this app's files. Below 0.4.0 the dashboard handed out MinIO admin keys instead, and
 * once UploadX moves an app to S3 it answers those old SDKs with a `410`.
 *
 * So `generateSignedURL` costs one dashboard round trip per read in hosted mode. Setting
 * `MINIO_*` instead bypasses the dashboard and takes priority — still the escape hatch, but
 * only for a self-run MinIO: hosted files live on UploadX's S3 after the migration.
 */
export async function createUploadxStorage(): Promise<Storage> {
  const { UploadxAPI } = await import("@uploadx-sdk/core/server");
  const api = await UploadxAPI.create();

  return {
    async put({ name, data, contentType }) {
      const [uploaded] = await api.uploadFiles([{ name, data, type: contentType }]);
      if (!uploaded) throw new Error("upload returned no file");
      return { key: uploaded.key, url: uploaded.url };
    },
    signedUrl: (key, ttlSeconds) => api.generateSignedURL(key, ttlSeconds),
    delete: (keys) => api.deleteFiles(keys),
  };
}

/**
 * Lazy singleton.
 *
 * Hosted mode makes `uploadx.crafter.run` a startup dependency, so construction is deferred
 * until the first media request rather than done at boot — an upload outage should not stop
 * the API from serving the other 27 routes.
 */
let cached: Promise<Storage> | null = null;
export const storage = (): Promise<Storage> => (cached ??= createUploadxStorage());
