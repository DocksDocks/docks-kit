import { isDeepStrictEqual } from 'node:util';
import { parse, stringify } from 'yaml';

export function parseYaml(text, options = {}) {
  return parse(text, { merge: true, uniqueKeys: false, ...options });
}

export function stringifyYaml(data) {
  return `${stringify(data, { indent: 2 }).replace(/\n*$/, '')}\n`;
}

export function deepEquals(left, right) {
  return isDeepStrictEqual(left, right);
}
