export const OBJECT_ID_SOURCE = "[0-9a-f]{40}|[0-9a-f]{64}";

export const OBJECT_ID = new RegExp(`^(?:${OBJECT_ID_SOURCE})$`);
