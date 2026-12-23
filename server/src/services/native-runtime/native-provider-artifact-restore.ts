import { createDecipheriv, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { cp, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { and, eq } from "drizzle-orm";
import { nativeProviderArtifacts, type Db } from "@paperclipai/db";
import { createLocalEncryptedCipher } from "../../secrets/local-encrypted-provider.js";
import type { StorageService } from "../../storage/types.js";
import { restoreNativeHarnessArchive } from "./native-harness-backup-archive.js";
import {
  aad, artifactReference, descriptorIdentity, digest, fail, fileDigest, launchRootIdentity,
  manifestIdentity, readDescriptor, schema, validDigest, verifyMaterialized,
  type BlobReference, type Descriptor, type NativeProviderArtifactReceipt,
} from "./native-provider-artifact-files.js";
import { canonicalProviderPackJson } from "./remote-provider-pack-verification.js";

export type ArtifactRestoreScope = {
  storage: StorageService;
  idleTimeoutMs?: number;
  runDownload(
    signal: AbortSignal,
    run: (storage: StorageService, signal?: AbortSignal) => Promise<void>,
  ): Promise<void>;
};

export type RestoreNativeProviderArtifactsInput = {
  db: Db;
  storage: StorageService;
  companyId: string;
  receipt: NativeProviderArtifactReceipt;
  targetRoot: string;
  signal?: AbortSignal;
  artifactRestoreScope?: ArtifactRestoreScope;
};

type Download = (reference: BlobReference, target: string, signal: AbortSignal) => Promise<void>;
type WrappedMaterial = {
  schema: string;
  companyId: string;
  artifactId: string;
  closureDigest: string;
  key: string;
  iv: string;
  tag: string;
  plaintext?: { sha256: string; byteSize: number };
};

type RestoreFlight = {
  consumers: number;
  controller: AbortController;
  scratch?: string;
  ready: Promise<string>;
};
const activeRestores = new WeakMap<Db, WeakMap<StorageService, Map<string, RestoreFlight>>>();

function flightsFor(input: RestoreNativeProviderArtifactsInput) {
  let stores = activeRestores.get(input.db);
  if (!stores) activeRestores.set(input.db, stores = new WeakMap());
  const storage = input.artifactRestoreScope?.storage ?? input.storage;
  let flights = stores.get(storage);
  if (!flights) stores.set(storage, flights = new Map());
  return flights;
}

async function waitForRestore(ready: Promise<string>, signal?: AbortSignal): Promise<string> {
  if (!signal) return ready;
  signal.throwIfAborted();
  let cancel!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([ready, aborted]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

function startRestore(prepare: (signal: AbortSignal) => Promise<string>): RestoreFlight {
  const controller = new AbortController();
  const flight: RestoreFlight = {
    consumers: 0,
    controller,
    ready: Promise.resolve().then(() => prepare(controller.signal)).then(async scratch => {
      if (flight.consumers === 0) await rm(scratch, { recursive: true, force: true });
      else flight.scratch = scratch;
      return scratch;
    }),
  };
  return flight;
}

export async function restoreProviderArtifacts(input: RestoreNativeProviderArtifactsInput, download: Download) {
  const receipt = input.receipt;
  if (receipt?.schema !== schema || !validDigest(receipt.closureDigest))
    fail("receipt_invalid");
  manifestIdentity(receipt.manifest);
  launchRootIdentity(receipt.launchRoot, receipt.manifest, receipt.accountUid);
  if (receipt.providerPackDigest !== receipt.manifest.digest)
    fail("receipt_invalid");
  const [row] = await input.db
    .select()
    .from(nativeProviderArtifacts)
    .where(
      and(
        eq(nativeProviderArtifacts.companyId, input.companyId),
        eq(nativeProviderArtifacts.id, receipt.artifactId),
        eq(nativeProviderArtifacts.closureDigest, receipt.closureDigest),
        eq(nativeProviderArtifacts.status, "ready"),
      ),
    );
  if (!row?.reference) fail("unavailable");
  const reference = artifactReference(
    row.reference!,
    input.companyId,
    row.id,
    receipt.closureDigest,
  );
  const expectedDescriptor = row.descriptor as Descriptor;
  if (
    digest(canonicalProviderPackJson(expectedDescriptor)) !==
    receipt.closureDigest
  )
    fail("descriptor_invalid");
  descriptorIdentity(expectedDescriptor, receipt);
  if (
    await verifyMaterialized(input.targetRoot, expectedDescriptor, input.signal)
  )
    return;

  input.signal?.throwIfAborted();
  const wrapped = JSON.parse(
    createLocalEncryptedCipher("read").decrypt(reference.material),
  ) as WrappedMaterial;
  if (
    wrapped.schema !== schema ||
    wrapped.companyId !== input.companyId ||
    wrapped.artifactId !== reference.artifactId ||
    wrapped.closureDigest !== receipt.closureDigest
  )
    fail("binding_mismatch");
  const flights = flightsFor(input);
  const key = digest(canonicalProviderPackJson({
    companyId: input.companyId, receipt, reference, descriptor: expectedDescriptor,
    idleTimeoutMs: input.artifactRestoreScope?.idleTimeoutMs ?? null,
  }));
  let flight = flights.get(key);
  if (!flight) {
    flight = startRestore(signal => prepareProviderArtifacts(reference, expectedDescriptor, wrapped, download, signal));
    flights.set(key, flight);
  }
  flight.consumers++;
  try {
    const scratch = await waitForRestore(flight.ready, input.signal);
    await publishProviderArtifacts(input, join(scratch, "restored"), expectedDescriptor);
  } finally {
    if (--flight.consumers === 0) {
      flights.delete(key);
      if (flight.scratch) await rm(flight.scratch, { recursive: true, force: true });
      else flight.controller.abort();
    }
  }
}

async function prepareProviderArtifacts(
  reference: BlobReference,
  expectedDescriptor: Descriptor,
  wrapped: WrappedMaterial,
  download: Download,
  signal: AbortSignal,
): Promise<string> {
  signal.throwIfAborted();
  const scratch = await mkdtemp(
    join(tmpdir(), "pc-provider-artifacts-restore-"),
  );
  let key: Buffer | undefined;
  try {
    key = Buffer.from(wrapped.key, "base64");
    if (key.length !== 32) fail("key_invalid");
    const encrypted = join(scratch, "encrypted"),
      archive = join(scratch, "archive"),
      restored = join(scratch, "restored");
    await download(reference, encrypted, signal);
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(wrapped.iv, "base64"),
    );
    decipher.setAAD(aad(reference.companyId, reference.artifactId, reference.closureDigest));
    decipher.setAuthTag(Buffer.from(wrapped.tag, "base64"));
    await pipeline(
      createReadStream(encrypted),
      decipher,
      createWriteStream(archive, { flags: "wx", mode: 0o600 }),
      { signal },
    );
    const actual = await fileDigest(archive, signal);
    if (
      actual.sha256 !== wrapped.plaintext?.sha256 ||
      actual.byteSize !== wrapped.plaintext?.byteSize
    )
      fail("object_changed");
    await restoreNativeHarnessArchive(archive, restored, signal);
    const descriptor = await readDescriptor(join(restored, "manifest.json"));
    if (canonicalProviderPackJson(descriptor) !== canonicalProviderPackJson(expectedDescriptor)) fail("descriptor_invalid");
    for (const entry of descriptor.entries) {
      const file = await fileDigest(join(restored, entry.name), signal);
      if (file.sha256 !== entry.sha256 || file.byteSize !== entry.byteSize) fail("object_changed");
    }
    signal.throwIfAborted();
    return scratch;
  } catch (error) {
    await rm(scratch, { recursive: true, force: true });
    throw error;
  } finally {
    key?.fill(0);
  }
}

async function publishProviderArtifacts(input: RestoreNativeProviderArtifactsInput, restored: string, expectedDescriptor: Descriptor) {
  input.signal?.throwIfAborted();
  const staging = `${input.targetRoot}.${randomUUID()}.pending`;
  try {
    await cp(restored, staging, {
      recursive: true,
      force: false,
      errorOnExist: true,
    });
    await verifyMaterialized(staging, expectedDescriptor, input.signal);
    input.signal?.throwIfAborted();
    try {
      await rename(staging, input.targetRoot);
    } catch (error) {
      if (
        !["EEXIST", "ENOTEMPTY"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
      if (
        !(await verifyMaterialized(
          input.targetRoot,
          expectedDescriptor,
          input.signal,
        ))
      )
        throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
