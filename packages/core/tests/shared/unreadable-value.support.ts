export function uncoercibleValue(message: string): object {
  return {
    [Symbol.toPrimitive]() {
      throw new Error(message);
    },
  };
}

export const UNREADABLE_VALUES = [
  [
    'a value that rejects string conversion',
    () => uncoercibleValue('coercion failed'),
  ],
  [
    'a Proxy that rejects instanceof checks',
    () =>
      new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('prototype unavailable');
          },
        },
      ),
  ],
] as const;
