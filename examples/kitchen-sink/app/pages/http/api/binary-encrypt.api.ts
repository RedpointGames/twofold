import { APIProps } from "@twofold/framework/types";
import { decryptBinary, encryptBinary } from "@twofold/framework/crypto";
import { webcrypto } from "crypto";

let ivByteSize = 48;

export async function GET(props: APIProps) {
  const original = webcrypto.getRandomValues(new Uint8Array(ivByteSize));
  const encrypted = await encryptBinary(original);
  const decrypted = await decryptBinary(encrypted);

  if (original.length !== decrypted.length) {
    return new Response("incorrect length", { status: 500 });
  }

  for (let i = 0; i < original.length; i++) {
    if (original[i] !== decrypted[i]) {
      return new Response(`value differs at ${i}`, { status: 500 });
    }
  }

  return new Response(`ok\n${original}\n${encrypted}\n${decrypted}`, {
    status: 200,
  });
}
