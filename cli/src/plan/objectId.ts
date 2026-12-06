/** An object ID of a SHA-1 or a SHA-256 repository: 40 or 64 lowercase hex digits. */
export const OBJECT_ID_SOURCE = "[0-9a-f]{40}|[0-9a-f]{64}";

/** A whole value that is one object ID (`OBJECT_ID_SOURCE`). */
export const OBJECT_ID = new RegExp(`^(?:${OBJECT_ID_SOURCE})$`);
