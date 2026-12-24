import { z } from "zod";
import type { FileIdentity } from "../../guards/safety/safety.types.ts";

const _SIGNED_DECIMAL_PATTERN = /^(?:0|-?[1-9][0-9]*)$/;
const _UNSIGNED_DECIMAL_PATTERN = /^(?:0|[1-9][0-9]*)$/;

/** Decimal string encoding of a POSIX `(dev, ino)` filesystem identity. */
export type DecimalFileIdentity = {
  dev: string;
  ino: string;
};

/** Strict Zod schema for decimal string `(dev, ino)` filesystem identities. */
export const DECIMAL_FILE_IDENTITY_SCHEMA: z.ZodType<DecimalFileIdentity> =
  z.strictObject({
    dev: z.string().regex(_SIGNED_DECIMAL_PATTERN),
    ino: z.string().regex(_UNSIGNED_DECIMAL_PATTERN),
  });

/** Encodes a `FileIdentity` into JSON-safe decimal string fields. */
export function createDecimalIdentityFromFileIdentity(
  identity: Readonly<FileIdentity>,
): DecimalFileIdentity {
  return {
    dev: identity.dev.toString(10),
    ino: identity.ino.toString(10),
  };
}

/** Decodes a validated `DecimalFileIdentity` back into `bigint` fields. */
export function createFileIdentityFromDecimalIdentity(
  identity: Readonly<DecimalFileIdentity>,
): FileIdentity {
  return {
    dev: BigInt(identity.dev),
    ino: BigInt(identity.ino),
  };
}
