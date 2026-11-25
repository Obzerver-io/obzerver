/** Math.max / Math.min over a list of any length: spreading a long list into them overflows the call stack. */
export const maxOf = (arr: number[]): number => arr.reduce((a, b) => (b > a ? b : a), -Infinity);
export const minOf = (arr: number[]): number => arr.reduce((a, b) => (b < a ? b : a), Infinity);
