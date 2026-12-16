/**
 * Browser bundle dist/vendor/identity.js: Agent DNA v2 (canonical bytes, fingerprint, validation,
 * secret scanning, legacy import, inscription retrieval and verification, system prompt) and
 * image processing. Same code as the zero-dependency immortal-resurrect package.
 */
export * from "../../packages/resurrect/src/index.js";
export { processAvatar, loadImage, cropRect, sha256HexBytes, bytesToB64, b64ToBytes, AVATAR_PX, AVATAR_TARGET_BYTES, AVATAR_INPUT_MAX } from "./image.js";
export type { Crop, ProcessedImage } from "./image.js";
export { buildDraftDna, EXAMPLE_DNA_V2 } from "./draft.js";
