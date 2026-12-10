import type { Json } from "./jq";

export type JsonObject = { [key: string]: Json };

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
