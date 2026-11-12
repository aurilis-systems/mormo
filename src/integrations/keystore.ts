import { createDecipheriv, pbkdf2Sync, scryptSync, timingSafeEqual } from "node:crypto";
import { keccak256, toBytes, type Hex } from "viem";

// Web3 Secret Storage (keystore v3) decryption: scrypt or pbkdf2, aes-128-ctr, keccak MAC.
// Used only at the moment of signing; the decrypted key is never kept.

interface KeystoreV3 {
  version: number;
  crypto?: Crypto;
  Crypto?: Crypto;
}
interface Crypto {
  cipher: string;
  ciphertext: string;
  cipherparams: { iv: string };
  kdf: "scrypt" | "pbkdf2";
  kdfparams: { dklen: number; salt: string; n?: number; r?: number; p?: number; c?: number; prf?: string };
  mac: string;
}

export function decryptKeystore(json: string, password: string): Hex {
  const ks = JSON.parse(json) as KeystoreV3;
  const c = ks.crypto ?? ks.Crypto;
  if (ks.version !== 3 || !c) throw new Error("not a v3 keystore");
  if (c.cipher !== "aes-128-ctr") throw new Error(`unsupported cipher ${c.cipher}`);
  const salt = Buffer.from(c.kdfparams.salt, "hex");
  let dk: Buffer;
  if (c.kdf === "scrypt") {
    const { n, r, p, dklen } = c.kdfparams as Required<Crypto["kdfparams"]>;
    // maxmem is a ceiling, not an allocation: scrypt uses about 128·N·r bytes (256 MB at N=2^18, r=8).
    dk = scryptSync(Buffer.from(password, "utf8"), salt, dklen, { N: n, r, p, maxmem: 1024 * 1024 * 1024 });
  } else if (c.kdf === "pbkdf2") {
    if (c.kdfparams.prf !== "hmac-sha256") throw new Error("unsupported pbkdf2 prf");
    dk = pbkdf2Sync(Buffer.from(password, "utf8"), salt, c.kdfparams.c!, c.kdfparams.dklen, "sha256");
  } else throw new Error(`unsupported kdf ${c.kdf}`);
  const ciphertext = Buffer.from(c.ciphertext, "hex");
  const mac = Buffer.from(toBytes(keccak256(Buffer.concat([dk.subarray(16, 32), ciphertext]))));
  if (!timingSafeEqual(mac, Buffer.from(c.mac, "hex"))) throw new Error("wrong keystore password");
  const decipher = createDecipheriv("aes-128-ctr", dk.subarray(0, 16), Buffer.from(c.cipherparams.iv, "hex"));
  const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return `0x${key.toString("hex")}` as Hex;
}
