import { Encrypter } from "age-encryption";

export function isAgePublicKey(key: string): boolean {
  // Limit decoding work and admit only native X25519 and ML-KEM-768+X25519.
  if (key.length > 1959 || !/^age(?:1pq)?1[02-9a-z]+$/.test(key)) return false;
  try {
    new Encrypter().addRecipient(key);
    return true;
  } catch {
    return false;
  }
}
