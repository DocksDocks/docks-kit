export type Json = null | boolean | number | string | Array<Json> | { [key: string]: Json };

export type JsonObject = { [key: string]: Json };

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
